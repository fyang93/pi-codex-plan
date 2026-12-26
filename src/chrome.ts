import { readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ApiBenefit, type ApiCredits, parseGrants, readCredits, verifiedSpent } from "./credits.ts";
import { accountKey, agentDir, codexDir, writePrivate } from "./shared.ts";

const marker = () => join(codexDir(), "credits-connection");
export const creditIdentity = (account: string, benefit: ApiBenefit) => accountKey(JSON.stringify([account, benefit.org]));

export async function creditConnection() {
	const value = await readFile(marker(), "utf8").catch(() => "");
	return /^browse:[0-9a-f]{16}$/.test(value) ? value.slice(7) : "";
}

export function browserWarning(error: unknown) {
	const message = error instanceof Error ? error.message : "";
	if (message.startsWith("Chrome not connected") || message.startsWith("Chrome disconnected"))
		return "Chrome disconnected. Run /setup-browse.";
	if (message.startsWith("Multiple pi-browse profiles")) return "Enable Pi Browse in only one Chrome profile.";
	switch (message) {
		case "Browser client unavailable": return "Pi Browse client unavailable. Install or update pi-browse and run /reload.";
		case "Unknown browse operation.": return "Update Pi Browse and reload its Chrome extension.";
		case "Platform sign-in required": return "Sign in to OpenAI Platform in Chrome.";
		case "Platform organization mismatch": return "Select the linked organization in OpenAI Platform.";
		case "Unverified Platform table": return "Could not verify the Platform credit grants table.";
		default: return "Could not verify Platform. Check your sign-in and billing access.";
	}
}

// The native bridge returns only the rendered USD table. It checks the
// selected organization and manages the lifetime of its own inactive tab.
async function observe(benefit: ApiBenefit, signal: AbortSignal, browseEntry?: string) {
	signal.throwIfAborted();
	// Follow the tool Pi already loaded, never probe a working tree for executable code.
	const root = browseEntry && isAbsolute(browseEntry)
		? dirname(dirname(browseEntry)) : join(agentDir(), "git/github.com/norepfy/pi-browse");
	const client = pathToFileURL(join(root, "native/client.mjs"));
	const { request } = await import(client.href).catch(() => { throw Error("Browser client unavailable"); });
	if (typeof request !== "function") throw Error("Browser client unavailable");
	const text = await request({ session: "pi-codex", op: "platformCredits", org: benefit.org }, signal, false);
	signal.throwIfAborted();
	const checkedAt = Date.now();
	const grants = typeof text === "string" && parseGrants(text, benefit, checkedAt);
	if (!grants) throw Error("Unverified Platform table");
	return { checkedAt, grants };
}

let initial: { id: string; period: number; snapshot: NonNullable<ApiCredits["snapshot"]> } | undefined;

export async function connectCredits(account: string, benefit: ApiBenefit, signal: AbortSignal, browseEntry?: string) {
	const id = creditIdentity(account, benefit);
	const snapshot = await observe(benefit, signal, browseEntry);
	await writePrivate(marker(), "browse:" + id);
	initial = { id, period: benefit.expiresAt, snapshot };
}

export async function disconnectCredits() {
	initial = undefined;
	await rm(marker(), { force: true });
}

export async function refreshCredits(account: string, benefit: ApiBenefit, signal: AbortSignal, previous?: ApiCredits, browseEntry?: string): Promise<ApiCredits> {
	const id = await creditConnection();
	if (!id || id !== creditIdentity(account, benefit) || benefit.expiresAt <= Date.now()) return readCredits(account, benefit);
	// Only automatic checks pass a previous reading from the same account's shared snapshot.
	if (previous?.org === benefit.org && previous.expiresAt === benefit.expiresAt
		&& previous.periodCents === benefit.periodCents && verifiedSpent(previous)) return previous;
	try {
		const first = initial;
		initial = undefined;
		const snapshot = first?.id === id && first.period === benefit.expiresAt && Date.now() - first.snapshot.checkedAt < 30_000
			? first.snapshot : await observe(benefit, signal, browseEntry);
		if (id === await creditConnection()) return { ...benefit, snapshot, verified: true };
	} catch { /* No verified reading: hide the balance and never renew an old timestamp. */ }
	return { ...benefit, stale: true };
}
