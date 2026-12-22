import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedBenefit, parseGrants } from "../src/credits.ts";
import { apiSegment, renderQuota, type Paint } from "../src/quota.ts";

const now = new Date(2026, 11, 22, 14, 0).getTime();
const benefit = { org: "org-test", expiresAt: new Date(2026, 11, 24, 14, 51, 47).getTime() };
const table = `Credit Grants
USD
US$22.00 / US$122.00
Received	State	Balance	Expires
Nov 24, 2026	Available	US$61.05 / US$100.00	Dec 24, 2026
Nov 17, 2026	Inactive	US$0.00 / US$22.00	-`;
const paint: Paint = { fg: (_, text) => text, bold: text => text };

test("uses remaining cents, not issued credit, spent amount, or inactive rows; rejects incomplete data", () => {
	assert.deepEqual(parseGrants(table, benefit, now), [{ cents: 6105, expiresAt: benefit.expiresAt }]);
	for (const invalid of ["", "US$100.00", "Received State Balance Expires", table + "\npartial",
		table.replace("61.05", "1,001.00"), table.replace("61.05", "6,1.05"), table.replace("Dec 24", "Dec 32"),
		table.replace("Dec 24", "Nov 30"), table.replace("Available", "Unknown")]) {
		assert.equal(parseGrants(invalid, benefit, now), undefined);
	}
	assert.equal(parseGrants(table, benefit, benefit.expiresAt), undefined);
	assert.deepEqual(parseGrants(table.replace("61.05", "0.00"), benefit, now), []);
});

test("zero, unknown, expiring and expired are distinct, including on a cached view", () => {
	const grants = parseGrants(table, benefit, now)!;
	const credits = { ...benefit, snapshot: { checkedAt: now, grants } };
	assert.equal(apiSegment(benefit, now).plain, "API credits ? exp 12-24 14:51");
	assert.match(apiSegment({ ...benefit, snapshot: { checkedAt: now, grants: [] } }, now).plain, /API credits \$0.00 as of/);
	const color = (at: number) => apiSegment(credits, at).paint({ ...paint, fg: c => c }, 0);
	assert.equal(color(now), "warning");
	assert.equal(color(benefit.expiresAt - 86_400_000), "error");
	assert.equal(apiSegment(credits, now).plain, "API credits $61.05 as of 12-22 14:00 exp 12-24 14:51");
	assert.equal(apiSegment(credits, benefit.expiresAt).plain, "Credits expired");
});

test("the credit countdown follows quota durations and disappears on narrow screens", () => {
	const grants = [{ cents: 10000, expiresAt: benefit.expiresAt }];
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	const line = (remaining: number) => renderQuota({ apiCredits }, 120, paint, benefit.expiresAt - remaining)[0];
	assert.equal(renderQuota({ apiCredits }, 120, paint, now)[0], "Codex │ Credits ~$100 (2d)");
	assert.equal(line(46 * 3600_000), "Codex │ Credits ~$100 (1d22h)");
	assert.equal(line(150 * 60_000), "Codex │ Credits ~$100 (2h30m)");
	assert.equal(line(60_000), "Codex │ Credits ~$100 (1m)");
	assert.equal(line(59_999), "Codex │ Credits ~$100 (<1m)");
	assert.equal(line(0), "Codex │ Credits expired");
	assert.equal(renderQuota({ apiCredits }, 13, paint, now)[0], "Credits ~$100");
});

test("only the expiration is highlighted, and a partial amount is never mistaken for the total", () => {
	const grants = [{ cents: 10000, expiresAt: benefit.expiresAt }, { cents: 5000, expiresAt: null }];
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	const tagged: Paint = { ...paint, fg: (c, s) => `<${c}>${s}` };
	assert.match(renderQuota({ apiCredits }, 90, tagged, now)[0], /<muted>Credits ~\$150 <warning>\(\$100 in 2d\)$/);
	grants.shift();
	assert.equal(renderQuota({ apiCredits }, 90, paint, now)[0], "Codex │ Credits ~$50");
});

test("groups the next expiry and omits expired grants without dropping later grants", () => {
	const grants = parseGrants(table + "\nNov 24, 2026 Available $0.05 / $2.00 Dec 23, 2026\nNov 24, 2026 Available $1.00 / $1.00 Dec 23, 2026", benefit, now)!;
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	assert.equal(renderQuota({ apiCredits }, 90, paint, now)[0], "Codex │ Credits ~$62.10 ($1.05 exp 12/23)");
	assert.equal(apiSegment(apiCredits, now).plain, "API credits $62.10 as of 12-22 14:00 $1.05 exp 12-23");
	assert.equal(apiSegment(apiCredits, now + 86_400_000).plain, "API credits $61.05 as of 12-22 14:00 exp 12-24 14:51");
	const usage = { rate_limit: { primary_window: { used_percent: 66, limit_window_seconds: 604_800 } } };
	for (let width = 1; width <= 145; width++) {
		const [line] = renderQuota({ apiCredits, usage, resets: 1 }, width, paint, now);
		assert.ok([...line].length <= width);
		if (width >= 8) assert.match(line, /Week 66%|Week ━+ 66%/);
	}
});

test("requires one active link from the current account, not just a benefit amount", async () => {
	const link = { state: "active", destination_type: "api_org", source_account_id: "a", destination_account_id: benefit.org };
	const promo = { benefit: { currency: "USD", expires_at: new Date(benefit.expiresAt).toISOString(), period_credit_amount_usd: "100.00" } };
	const get = (links: unknown[]) => linkedBenefit("a", async path => path.includes("/benefits/") ? promo : { links });
	assert.deepEqual(await get([link]), benefit);
	for (const links of [[], [link, link], [{ ...link, source_account_id: "b" }], [{ ...link, state: "inactive" }]]) {
		assert.equal(await get(links), undefined);
	}
});
