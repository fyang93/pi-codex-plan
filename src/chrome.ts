import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ApiBenefit, type ApiCredits, parseGrants, readCredits, verifiedSpent } from "./credits.ts";
import { accountKey, agentDir } from "./shared.ts";

const marker = () => join(agentDir(), "codex-plan-chrome");
const identity = (account: string, benefit: ApiBenefit) => accountKey(JSON.stringify([account, benefit.org]));

export async function chromeProfile() {
	const value = await readFile(marker(), "utf8").catch(() => "");
	return /^browse:[0-9a-f]{16}$/.test(value) ? value.slice(7) : "";
}

// The native bridge returns only the rendered USD table. It checks the
// selected organization and manages the lifetime of its own inactive tab.
async function observe(benefit: ApiBenefit, signal: AbortSignal) {
	signal.throwIfAborted();
	const client = join(agentDir(), "git/github.com/norepfy/pi-browse/native/client.mjs");
	const { request } = await import(pathToFileURL(client).href);
	const text = await request({ session: "pi-codex-plan", op: "platformCredits", org: benefit.org }, signal, false);
	signal.throwIfAborted();
	const checkedAt = Date.now();
	const grants = typeof text === "string" && parseGrants(text, benefit, checkedAt);
	if (!grants) throw Error("Unverified Platform table");
	return { checkedAt, grants };
}

let initial: { id: string; period: number; snapshot: NonNullable<ApiCredits["snapshot"]> } | undefined;

export async function connectCredits(account: string, benefit: ApiBenefit, signal: AbortSignal) {
	const id = identity(account, benefit);
	const snapshot = await observe(benefit, signal);
	await writeFile(marker(), "browse:" + id, { mode: 0o600 });
	initial = { id, period: benefit.expiresAt, snapshot };
}

export async function disconnectCredits() {
	initial = undefined;
	await rm(marker(), { force: true });
}

export async function refreshCredits(account: string, benefit: ApiBenefit, signal: AbortSignal, previous?: ApiCredits): Promise<ApiCredits> {
	const id = await chromeProfile();
	if (!id || id !== identity(account, benefit) || benefit.expiresAt <= Date.now()) return readCredits(account, benefit);
	// Only automatic checks pass a previous reading from the same account's shared snapshot.
	if (previous?.org === benefit.org && previous.expiresAt === benefit.expiresAt
		&& previous.periodCents === benefit.periodCents && verifiedSpent(previous)) return previous;
	try {
		const first = initial;
		initial = undefined;
		const snapshot = first?.id === id && first.period === benefit.expiresAt && Date.now() - first.snapshot.checkedAt < 30_000
			? first.snapshot : await observe(benefit, signal);
		if (id === await chromeProfile()) return { ...benefit, snapshot, verified: true };
	} catch { /* No verified reading: hide the balance and never renew an old timestamp. */ }
	return { ...benefit, stale: true };
}
