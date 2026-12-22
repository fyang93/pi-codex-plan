import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { accountKey, agentDir } from "./shared.ts";

export interface ApiBenefit {
	org: string;
	expiresAt: number;
	periodCents?: number;
}

interface Grant {
	cents: number;
	issuedCents?: number; // Absent in older imports.
	expiresAt: number | null;
}

export interface ApiCredits extends ApiBenefit {
	stale?: boolean;
	verified?: boolean;
	snapshot?: { checkedAt: number; grants: Grant[] };
}

/** A new period can appear before its grant posts. Require a matching grant, not just a zero sum. */
export function verifiedSpent(credits: ApiCredits): boolean {
	const grants = credits.snapshot?.grants;
	return credits.verified === true && !credits.stale && Array.isArray(grants)
		&& grants.every(g => g?.cents === 0)
		&& grants.some(g => g.expiresAt === credits.expiresAt && (g.issuedCents ?? 0) > 0
			&& (credits.periodCents === undefined || g.issuedCents === credits.periodCents));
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
			benefit?: { currency?: string; expires_at?: string; period_credit_amount_usd?: string | number };
		}>,
	]);
	const active = links.links?.filter(link => link.source_account_id === account
		&& link.destination_type === "api_org" && link.state === "active");
	if (active?.length !== 1 || promo.benefit?.currency !== "USD") return;
	const org = active[0].destination_account_id;
	const expiresAt = Date.parse(promo.benefit.expires_at ?? "");
	if (typeof org !== "string" || !/^org-[\w-]+$/.test(org) || !Number.isFinite(expiresAt)) return;
	const amount = promo.benefit.period_credit_amount_usd;
	const periodCents = Math.round(Number(amount) * 100);
	return /^\d+(\.\d{1,2})?$/.test(String(amount)) && Number.isSafeInteger(periodCents) && periodCents > 0
		? { org, expiresAt, periodCents } : { org, expiresAt };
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
	const benefitDay = date.format(benefit.expiresAt);
	for (const row of rows.slice(header + 1)) {
		if (!row.trim()) continue;
		const fields = row.trim().match(grantRow);
		if (!fields) return;
		const [, status, remaining, issued, end] = fields;
		const cents = money(remaining);
		const issuedCents = money(issued);
		if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(issuedCents) || cents > issuedCents) return;
		// Platform also labels spent grants Inactive. Keep only zero balances expiring this period.
		const spent = (status === "Inactive" || status === "Exhausted" || status === "Used") && !cents && end === benefitDay;
		if (!issuedCents || (status !== "Available" && !spent)) continue;
		// Other grants have only a calendar date. Stop counting them at the start of that day.
		const expiresAt = end === "-" ? null : end === benefitDay ? benefit.expiresAt : Date.parse(end);
		if (!cents && expiresAt !== null && expiresAt <= now) continue;
		if (expiresAt !== null && (!Number.isFinite(expiresAt) || date.format(expiresAt) !== end || expiresAt <= now)) return;
		grants.push({ cents, issuedCents, expiresAt });
	}
	return grants;
}

const file = () => join(agentDir(), "codex-plan-api-credits.json");
export const creditKey = (account: string, benefit: ApiBenefit) => accountKey(JSON.stringify([account, benefit.org, benefit.expiresAt]));

export async function readCredits(account: string, benefit: ApiBenefit): Promise<ApiCredits> {
	try {
		return decodeCredits(account, benefit, await readFile(file(), "utf8"));
	} catch { return benefit; }
}

export function decodeCredits(account: string, benefit: ApiBenefit, json: string): ApiCredits {
	try {
		const saved = JSON.parse(json);
		if (saved.key === creditKey(account, benefit) && Number.isFinite(saved.checkedAt) && saved.checkedAt <= Date.now()
			&& Array.isArray(saved.grants) && saved.grants.every((g: Grant) => Number.isSafeInteger(g.cents)
				&& g.cents >= 0 && (g.expiresAt === null || Number.isFinite(g.expiresAt))
				&& (g.issuedCents === undefined ? g.cents > 0 : Number.isSafeInteger(g.issuedCents) && g.issuedCents > 0 && g.cents <= g.issuedCents))) {
			// A legacy import has a known denominator only for a single matching subscription grant.
			const [grant] = saved.grants;
			if (saved.grants.length === 1 && grant.issuedCents === undefined && grant.expiresAt === benefit.expiresAt
				&& benefit.periodCents && grant.cents <= benefit.periodCents) grant.issuedCents = benefit.periodCents;
			// Older snapshots may have been collected by the retired browser reader.
			const stale = saved.manual !== true || Date.now() - saved.checkedAt > 5 * 60_000;
			return { ...benefit, stale, snapshot: { grants: saved.grants, checkedAt: saved.checkedAt } };
		}
	} catch { /* No matching import. */ }
	return benefit;
}

export async function saveCredits(account: string, benefit: ApiBenefit, grants: Grant[], checkedAt = Date.now()) {
	const tmp = file() + "." + randomUUID() + ".tmp";
	try {
		await writeFile(tmp, JSON.stringify({ key: creditKey(account, benefit), manual: true, checkedAt, grants }), { mode: 0o600 });
		await rename(tmp, file());
	} finally {
		await rm(tmp, { force: true });
	}
}
