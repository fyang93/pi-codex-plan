/**
 * Cross-session refresh coordination: every pi session reads and writes one snapshot file in the
 * agent directory, and a lock directory makes sure only one of them talks to the backend at a time.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import timers from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";

/** After this grace period, reclaim crashed owners and old timestamp-only locks. */
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 250;
const LOCK_POLLS = 100;

export const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

export const codexDir = () => join(agentDir(), "codex");

export async function writePrivate(path: string, contents: string) {
	await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(tmp, contents, { mode: 0o600, flag: "wx" });
		await fs.rename(tmp, path);
	} catch (error) {
		await fs.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

/** Identifies the logged-in account and credential generation without storing the credential itself. */
export const accountKey = (secret: string) => createHash("sha256").update(secret).digest("hex").slice(0, 16);

export interface Snapshot<V> {
	key: string;
	/** When the last attempt started, successful or not. */
	fetchedAt: number;
	/** Backend-imposed cooldown; no request before this time. */
	retryAt: number;
	view: V;
}

export interface Fetched<V> { view: V; retryAt?: number; key?: string }

function liveOwner(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0); // Probe only; no signal is sent.
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function sharedRefresh<V>(name: string) {
	const dir = codexDir(); // A pending refresh must never write into a different profile.
	const file = () => join(dir, `${name}.json`);
	const lockDir = join(dir, `${name}.lock`);
	const newOwner = () => `${Date.now()}-${process.pid}-${randomUUID()}`;
	// Kept in memory as well, so throttling still works if the directory is not writable.
	let state: Snapshot<V> | undefined;

	const read = async (key: string): Promise<Snapshot<V> | undefined> => {
		try {
			const snapshot = JSON.parse(await fs.readFile(file(), "utf8"));
			return snapshot?.key === key && typeof snapshot.fetchedAt === "number"
				&& typeof snapshot.retryAt === "number" && snapshot.view && typeof snapshot.view === "object"
				? snapshot : undefined;
		} catch {
			return;
		}
	};

	const write = async (snapshot: Snapshot<V>, owner: string) => {
		const tmp = `${file()}.${randomUUID()}.tmp`;
		try {
			await fs.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
			await fs.access(join(lockDir, owner));
			await fs.rename(tmp, file());
		} catch {
			await fs.rm(tmp, { force: true }).catch(() => {});
		}
	};

	// Never remove a shared directory recursively. Even a delayed unlink can only
	// remove the observed marker (or a legacy file), not a successor's directory.
	const release = async (owner: string) => {
		const path = join(lockDir, owner);
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await fs.unlink(path);
				await fs.rmdir(lockDir).catch(() => {}); // Empty directories are replaceable.
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT" || attempt === 2) return;
				await sleep(10);
			}
		}
	};

	const reclaim = async () => {
		let owner: string | undefined;
		let time: string, pid: string;
		try {
			const entries = await fs.readdir(lockDir);
			if (!entries.length) return fs.rmdir(lockDir);
			if (entries.length !== 1 || !/^\d+-\d+-[0-9a-f-]{36}$/.test(entries[0])) return;
			owner = entries[0];
			[time, pid] = owner.split("-");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") return;
			// Older versions wrote a timestamp or timestamp:pid:uuid.
			[time, pid] = (await fs.readFile(lockDir, "utf8")).split(":");
		}
		const age = Date.now() - (Number(time) || (await fs.stat(lockDir)).mtimeMs);
		if (age < LOCK_STALE_MS || (age < 2 * LOCK_STALE_MS && liveOwner(Number(pid)))) return;
		if (owner) await release(owner);
		else await fs.unlink(lockDir); // unlink cannot remove a new-style lock directory.
	};

	const lock = async (): Promise<string | undefined> => {
		// Publish a nonempty directory atomically. A competing rename can
		// replace an empty directory but never another owner's marker.
		const owner = newOwner();
		const tmp = `${lockDir}.${owner}`;
		try {
			await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
			await fs.writeFile(join(tmp, owner), "");
		} catch {
			// Without a writable agent directory, fall back to per-session throttling.
			await fs.rmdir(tmp).catch(() => {});
			return owner;
		}
		try {
			await fs.rename(tmp, lockDir);
		} catch {
			await reclaim().catch(() => {});
			try {
				await fs.rename(tmp, lockDir);
			} catch {
				await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
				return;
			}
		}
		return owner;
	};

	return {
		/**
		 * Returns the newest view for this account. Fetches only if no session has tried within
		 * `minAge` and no cooldown is active; otherwise the shared snapshot is reused.
		 */
		async refresh(key: string, minAge: number, fetcher: (previous?: V) => Promise<Fetched<V>>): Promise<{ view?: V; fetched: boolean }> {
			if (state?.key !== key) state = undefined;
			const fresh = async () => {
				const shared = await read(key);
				if (shared && shared.fetchedAt >= (state?.fetchedAt ?? 0)) state = shared;
				return Boolean(state) && (Date.now() < state!.retryAt || Date.now() - state!.fetchedAt < minAge);
			};
			// While another session is fetching, wait for its snapshot instead of sending a second request.
			let owner: string | undefined;
			for (let i = 0; i < LOCK_POLLS && !(await fresh()); i++) {
				owner = await lock();
				if (owner) break;
				await sleep(LOCK_POLL_MS);
			}
			if (!owner) return { view: state?.view, fetched: false };
			try {
				if (await fresh()) return { view: state?.view, fetched: false };
				const fetchedAt = Date.now();
				// Rotate the marker to renew the lease. A delayed reaper of the old
				// marker cannot invalidate a renewal, and PID reuse cannot pin a lock.
				let renewal = Promise.resolve();
				const timer = timers.setInterval(() => {
					renewal = renewal.then(async () => {
						const next = newOwner();
						await fs.rename(join(lockDir, owner!), join(lockDir, next));
						owner = next;
					}).catch(() => {});
				}, LOCK_STALE_MS).unref();
				let result: Fetched<V>;
				try {
					result = await fetcher(state?.view);
				} finally {
					timers.clearInterval(timer);
					await renewal;
				}
				state = { key: result.key ?? key, fetchedAt, retryAt: result.retryAt ?? 0, view: result.view };
				await write(state, owner);
				return { view: state.view, fetched: true };
			} finally {
				await release(owner);
			}
		},
		/** Earliest time a request with the given `minAge` would be sent. */
		nextAt: (minAge: number) => state ? Math.max(state.retryAt, state.fetchedAt + minAge) : 0,
		forget: () => { state = undefined; },
	};
}
