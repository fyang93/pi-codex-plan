/**
 * Cross-session refresh coordination: every pi session reads and writes one snapshot file in the
 * agent directory, and a lock directory makes sure only one of them talks to the backend at a time.
 */

import { createHash, randomUUID } from "node:crypto";
import { watch, watchFile, unwatchFile } from "node:fs";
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

/** Watch the directory, not the inode: writes replace files atomically. */
export function watchFiles(dir: string, handlers: Record<string, () => void>) {
	let stop: (() => void) | undefined;
	const fallback = () => {
		const entries = Object.entries(handlers);
		for (const [file, fn] of entries) watchFile(join(dir, file), { persistent: false, interval: 1000 }, fn);
		stop = () => {
			for (const [file, fn] of entries) unwatchFile(join(dir, file), fn);
		};
	};
	try {
		const watcher = watch(dir, { persistent: false }, (_, name) => {
			if (!name) for (const fn of new Set(Object.values(handlers))) fn();
			else if (Object.hasOwn(handlers, name)) handlers[name]();
		});
		stop = () => watcher.close();
		watcher.once("error", () => {
			watcher.close();
			if (stop) fallback();
		});
	} catch {
		fallback();
	}
	return () => {
		stop?.();
		stop = undefined;
	};
}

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
	revision?: string;
	manual?: boolean;
	/** Previous credential fingerprint, only for a verified same-account renewal. */
	renewedFrom?: string;
	/** When the last attempt started, successful or not. */
	fetchedAt: number;
	/** Backend-imposed cooldown; no request before this time. */
	retryAt: number;
	view: V;
}

export interface Fetched<V> { view: V; retryAt?: number; key?: string; renewedFrom?: string }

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
	// Retain the last matching reading across transient disk failures.
	let state: Snapshot<V> | undefined;

	const read = async (key: string, includeRenewal = false): Promise<Snapshot<V> | undefined> => {
		try {
			const snapshot = JSON.parse(await fs.readFile(file(), "utf8"));
			return (snapshot?.key === key || (includeRenewal && snapshot?.renewedFrom === key))
				&& typeof snapshot.key === "string" && typeof snapshot.fetchedAt === "number"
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

	const lock = async (): Promise<string | undefined | null> => {
		// Publish a nonempty directory atomically. A competing rename can
		// replace an empty directory but never another owner's marker.
		const owner = newOwner();
		const tmp = `${lockDir}.${owner}`;
		try {
			await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
			await fs.writeFile(join(tmp, owner), "");
		} catch {
			// Without coordination, never send one request per session.
			await fs.rmdir(tmp).catch(() => {});
			return null;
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
		read,
		/**
		 * Returns the newest view for this account. Fetches only if no session has tried within
		 * `minAge` and no cooldown is active; otherwise the shared snapshot is reused.
		 */
		async refresh(key: string, minAge: number, fetcher: (previous?: V) => Promise<Fetched<V>>, joinManual = false) {
			// An overlapping manual refresh can satisfy this request, but a snapshot
			// already present at entry cannot. Never join a post-mutation check.
			let initial: string | undefined;
			let joined = false;
			const outcome = (fetched: boolean) => ({ key: state?.key, view: state?.view, revision: state?.revision, fetched, joined });
			if (state?.key !== key) state = undefined;
			const fresh = async () => {
				const shared = await read(key, true);
				initial ??= shared?.revision ?? "";
				// Only a publication made while waiting can bridge a token renewal.
				const newer = !!shared?.revision && shared.revision !== initial;
				if (shared && (shared.key === key || newer) && shared.fetchedAt >= (state?.fetchedAt ?? 0)) {
					state = shared;
					joined = joinManual && newer && !!shared.manual;
					if (joined) return true;
				}
				return Boolean(state) && (Date.now() < state!.retryAt || Date.now() - state!.fetchedAt < minAge);
			};
			// While another session is fetching, wait for its snapshot instead of sending a second request.
			let owner: string | null | undefined;
			for (let i = 0; i < LOCK_POLLS && !(await fresh()); i++) {
				owner = await lock();
				if (owner !== undefined) break;
				await sleep(LOCK_POLL_MS);
			}
			if (!owner) return outcome(false);
			try {
				if (await fresh()) return outcome(false);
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
				state = { key: result.key ?? key, fetchedAt, retryAt: result.retryAt ?? 0, view: result.view,
					revision: randomUUID(), manual: joinManual, renewedFrom: result.renewedFrom };
				await write(state, owner);
				return outcome(true);
			} finally {
				await release(owner);
			}
		},
		/** Earliest time a request with the given `minAge` would be sent. */
		nextAt: (minAge: number) => state ? Math.max(state.retryAt, state.fetchedAt + minAge) : 0,
		forget: () => { state = undefined; },
	};
}
