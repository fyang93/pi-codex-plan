import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedBenefit, parseGrants, verifiedSpent } from "../src/credits.ts";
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
const tagged: Paint = { ...paint, fg: (c, s) => `<${c}>${s}` };

test("uses remaining cents, not issued credit, spent amount, or historical rows; rejects incomplete data", () => {
	assert.deepEqual(parseGrants(table, benefit, now), [{ cents: 6105, issuedCents: 10000, expiresAt: benefit.expiresAt }]);
	for (const invalid of ["", "US$100.00", "Received State Balance Expires", table + "\npartial",
		table.replace("61.05", "1,001.00"), table.replace("61.05", "6,1.05"), table.replace("Dec 24", "Dec 32"),
		table.replace("Dec 24", "Nov 30"), table.replace("Available", "Unknown")]) {
		assert.equal(parseGrants(invalid, benefit, now), undefined);
	}
	assert.equal(parseGrants(table, benefit, benefit.expiresAt), undefined);
	assert.deepEqual(parseGrants(table.replace("Available", "Expired"), benefit, now), []);
});

test("Credit shares the 5h and Week bars and shows used percent beside remaining / issued dollars", () => {
	const grants = parseGrants(table.replace("61.05", "96.58"), benefit, now)!;
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	const usage = { rate_limit: {
		primary_window: { used_percent: 12, limit_window_seconds: 18_000 },
		secondary_window: { used_percent: 59, limit_window_seconds: 604_800 },
	} };
	const view = { usage, apiCredits };
	const [line] = renderQuota(view, 150, paint, now);
	assert.match(line, /^Codex │ 5h (━+) 12% │ Week \1 59% │ Credit 2d \1 3% \$96\.58\/\$100$/);
	assert.match(renderQuota(view, 150, tagged, now)[0], /<muted>Credit <muted>2d <muted>━<dim>━+ <muted>3%/);
	for (let width = 1; width <= 160; width++) {
		const [narrow] = renderQuota(view, width, paint, now);
		assert.ok(narrow.length <= width);
		if (width >= 26) assert.match(narrow, /\$96\.58/);
		if (width >= 8) assert.match(narrow, /Week (━+ )?59%/);
	}
});

test("Credit uses the same color as Week for the label, countdown, fill and usage at every threshold", () => {
	const expiresAt = now + 3600_000;
	for (const [cents, used, color] of [[5000, 50, "muted"], [4900, 51, "warning"], [2500, 75, "warning"], [2400, 76, "error"]] as const) {
		const grants = [{ cents, issuedCents: 10000, expiresAt }];
		const apiCredits = { ...benefit, expiresAt, snapshot: { checkedAt: now, grants } };
		const usage = { rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: expiresAt / 1000 } } };
		const [line] = renderQuota({ usage, apiCredits }, 120, tagged, now);
		const [, week, credits] = line.split("<dim> │ ");
		assert.ok(week.startsWith(`<${color}>Week`));
		assert.equal(credits.split(" $")[0], week.replace("Week", "Credit"));
	}
});

test("80 columns keep three bars and the balance before sacrificing the window bars", () => {
	const expiresAt = now + 13 * 86_400_000 + 7 * 3_600_000;
	const grants = [{ cents: 9658, issuedCents: 10000, expiresAt }];
	const apiCredits = { ...benefit, expiresAt, snapshot: { checkedAt: now, grants } };
	const usage = { rate_limit: {
		primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: now / 1000 + 9000 },
		secondary_window: { used_percent: 59, limit_window_seconds: 604_800, reset_at: now / 1000 + 273600 },
	} };
	const view = { usage, apiCredits, resets: 2 };
	assert.match(renderQuota(view, 80, paint, now)[0], /Credit 13d7h ━━━━ 3% \$96\.58 │ 2 resets$/);
	assert.match(renderQuota(view, 70, paint, now)[0], /5h 2h30m ━+ 12% │ Week 3d4h ━+ 59% │ \$96\.58 \(13d7h\)/);
});

test("a non-expiring grant has no countdown, and the bar uses its actual issued amount", () => {
	const grants = [{ cents: 500, issuedCents: 2500, expiresAt: null }];
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	assert.match(renderQuota({ apiCredits }, 80, tagged, now)[0], /<error>Credit <error>━+<dim>━+ <error>80% \$5\/\$25$/);
});

test("a fully spent current grant shows 100%, not an unknown balance or an expired grant", () => {
	for (const state of ["Available", "Inactive", "Exhausted", "Used"]) {
		const grants = parseGrants(table.replace("Available", state).replace("61.05", "0.00"), benefit, now)!;
		const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
		assert.match(renderQuota({ apiCredits }, 90, paint, now)[0], /Credit 2d ━+ 100% \$0\/\$100$/);
	}
});

test("pausing needs a verified spent period grant and no other balance", () => {
	const grant = { cents: 0, issuedCents: 10000, expiresAt: benefit.expiresAt };
	const other = { ...grant, issuedCents: 500, expiresAt: now + 3600_000 };
	const credits = { ...benefit, verified: true, periodCents: 10000, snapshot: { checkedAt: now, grants: [other, grant] } };
	assert.equal(verifiedSpent(credits), true);
	assert.match(renderQuota({ apiCredits: credits }, 90, paint, now)[0], /Credit 2d ━+ 100% \$0\/\$105$/);
	assert.equal(verifiedSpent({ ...credits, stale: true }), false);
	assert.equal(verifiedSpent({ ...credits, verified: undefined }), false);
	for (const grants of [[], [other], [{ ...other, expiresAt: grant.expiresAt }], [grant, { ...other, cents: 1 }]]) {
		assert.equal(verifiedSpent({ ...credits, snapshot: { checkedAt: now, grants } }), false);
	}
});

test("inactive grants with a positive balance or a different expiry stay excluded", () => {
	const inactive = table.replace("Available", "Inactive");
	assert.deepEqual(parseGrants(inactive, benefit, now), []);
	assert.deepEqual(parseGrants(inactive.replace("61.05", "0.00").replace("Dec 24", "Dec 25"), benefit, now), []);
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
	assert.equal(apiSegment(credits, benefit.expiresAt).plain, "Credit expired");
});

test("the credit countdown follows quota durations and disappears on narrow screens", () => {
	const grants = [{ cents: 10000, expiresAt: benefit.expiresAt }];
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	const line = (remaining: number) => renderQuota({ apiCredits }, 120, paint, benefit.expiresAt - remaining)[0];
	assert.equal(renderQuota({ apiCredits }, 120, paint, now)[0], "Codex │ $100 (2d)");
	assert.equal(line(46 * 3600_000), "Codex │ $100 (1d22h)");
	assert.equal(line(150 * 60_000), "Codex │ $100 (2h30m)");
	assert.equal(line(60_000), "Codex │ $100 (1m)");
	assert.equal(line(59_999), "Codex │ $100 (<1m)");
	assert.equal(line(0), "Codex │ Credit expired");
	assert.equal(renderQuota({ apiCredits }, 4, paint, now)[0], "$100");
});

test("only the expiration is highlighted, and a partial amount is never mistaken for the total", () => {
	const grants = [{ cents: 10000, expiresAt: benefit.expiresAt }, { cents: 5000, expiresAt: null }];
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	assert.match(renderQuota({ apiCredits }, 90, tagged, now)[0], /<muted>\$150 <warning>\(\$100 in 2d\)$/);
	grants.shift();
	assert.equal(renderQuota({ apiCredits }, 90, paint, now)[0], "Codex │ $50");
});

test("groups the next expiry and omits expired grants without dropping later grants", () => {
	const grants = parseGrants(table + "\nNov 24, 2026 Available $0.05 / $2.00 Dec 23, 2026\nNov 24, 2026 Available $1.00 / $1.00 Dec 23, 2026", benefit, now)!;
	const apiCredits = { ...benefit, snapshot: { checkedAt: now, grants } };
	assert.match(renderQuota({ apiCredits }, 90, paint, now)[0], /Credit \$1\.05 exp 12\/23 ━+ 40% \$62\.10\/\$103$/);
	assert.match(renderQuota({ apiCredits }, 90, paint, now + 86_400_000)[0], /Credit 1d ━+ 39% \$61\.05\/\$100$/);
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
	assert.deepEqual(await get([link]), { ...benefit, periodCents: 10000 });
	for (const links of [[], [link, link], [{ ...link, source_account_id: "b" }], [{ ...link, state: "inactive" }]]) {
		assert.equal(await get(links), undefined);
	}
});
