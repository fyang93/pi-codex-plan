import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { accountKey, agentDir } from "./shared.ts";

export interface ApiBenefit {
	org: string;
	expiresAt: number;
}

interface Grant {
	cents: number;
	expiresAt: number | null;
}

export interface ApiCredits extends ApiBenefit {
	snapshot?: { checkedAt: number; grants: Grant[] };
}

interface Link {
	source_account_id: string;
	destination_type: string;
	destination_account_id: string;
	state: string;
}

/** ChatGPT knows the benefit period, NOT the unspent balance. Never use period_credit_amount_usd as a balance. */
export async function linkedBenefit(account: string, get: (path: string) => Promise<unknown>): Promise<ApiBenefit | undefined> {
	const path = "/product-account-links/accounts/" + encodeURIComponent(account);
	const [links, promo] = await Promise.all([
		get(path + "?destination_types=api_org") as Promise<{ links?: Link[] }>,
		get(path + "/benefits/chatgpt_api_credits_promo?destination_type=api_org") as Promise<{
			benefit?: { currency?: string; expires_at?: string };
		}>,
	]);
	const active = links.links?.filter(link => link.source_account_id === account
		&& link.destination_type === "api_org" && link.state === "active");
	if (active?.length !== 1 || promo.benefit?.currency !== "USD") return;
	const org = active[0].destination_account_id;
	const expiresAt = Date.parse(promo.benefit.expires_at ?? "");
	if (typeof org === "string" && /^org-[\w-]+$/.test(org) && Number.isFinite(expiresAt)) return { org, expiresAt };
}

const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const money = (text: string) => Number(text.replace(/[,.$A-Z]/g, ""));
const dollars = String.raw`(?:US)?\$(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}`;
const day = String.raw`[A-Z][a-z]{2} \d{1,2}, \d{4}`;
const grantRow = new RegExp(String.raw`^${day}\s+(Available|Inactive|Expired|Exhausted|Used)\s+(${dollars})\s*/\s*(${dollars})\s+(-|${day})$`);

/** Only accept the Credit Grants table, never its page-wide spent / issued summary. */
export function parseGrants(text: string, benefit: ApiBenefit, now: number): Grant[] | undefined {
	const rows = text.trim().split(/\r?\n/);
	const header = rows.findIndex(row => /^Received\s+State\s+Balance\s+Expires$/i.test(row.trim()));
	if (header < 0 || header === rows.length - 1 || benefit.expiresAt <= now) return;
	const grants: Grant[] = [];
	for (const row of rows.slice(header + 1)) {
		if (!row.trim()) continue;
		const fields = row.trim().match(grantRow);
		if (!fields) return;
		const [, status, remaining, issued, end] = fields;
		const cents = money(remaining);
		if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(money(issued)) || cents > money(issued)) return;
		if (status !== "Available" || !cents) continue;
		// Other grants have only a calendar date. Stop counting them at the start of that day.
		const expiresAt = end === "-" ? null : end === date.format(benefit.expiresAt) ? benefit.expiresAt : Date.parse(end);
		if (expiresAt !== null && (!Number.isFinite(expiresAt) || date.format(expiresAt) !== end || expiresAt <= now)) return;
		grants.push({ cents, expiresAt });
	}
	return grants;
}

const file = () => join(agentDir(), "codex-plan-api-credits.json");
const key = (account: string, benefit: ApiBenefit) => accountKey(JSON.stringify([account, benefit.org, benefit.expiresAt]));

export async function readCredits(account: string, benefit: ApiBenefit): Promise<ApiCredits> {
	try {
		const saved = JSON.parse(await readFile(file(), "utf8"));
		if (saved.key === key(account, benefit) && Number.isFinite(saved.checkedAt) && saved.checkedAt <= Date.now()
			&& Array.isArray(saved.grants) && saved.grants.every((g: Grant) => Number.isSafeInteger(g.cents)
				&& g.cents > 0 && (g.expiresAt === null || Number.isFinite(g.expiresAt)))) {
			return { ...benefit, snapshot: { grants: saved.grants, checkedAt: saved.checkedAt } };
		}
	} catch { /* No matching import. */ }
	return benefit;
}

export async function saveCredits(account: string, benefit: ApiBenefit, grants: Grant[]) {
	const tmp = file() + "." + randomUUID() + ".tmp";
	try {
		await writeFile(tmp, JSON.stringify({ key: key(account, benefit), checkedAt: Date.now(), grants }), { mode: 0o600 });
		await rename(tmp, file());
	} finally {
		await rm(tmp, { force: true });
	}
}
