import assert from "node:assert/strict";
import { test } from "node:test";
import { renderQuota, windows, windowLabel, remainingColor, formatDuration, formatResetWindow, wantsGradient, type Paint } from "../src/quota.ts";

const plain: Paint = { fg: (_color, text) => text, bold: (text) => text };
const tagged: Paint = { fg: (color, text) => `<${color}>${text}`, bold: (text) => `*${text}*` };
const NOW = Date.UTC(2026, 9, 1, 12, 0);
const usage = { rate_limit: {
	primary_window: { used_percent: 59, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 3 * 86_400 + 4 * 3600 },
	secondary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 2 * 3600 + 30 * 60 },
} };

test("windows are shown shortest first with sub-bar labels", () => {
	assert.deepEqual(windows(usage).map((w) => windowLabel(w.limit_window_seconds)), ["5h", "Week"]);
	assert.equal(windowLabel(86_400), "Day");
	assert.equal(formatDuration(3 * 86_400_000 + 4 * 3_600_000), "3d4h");
});

test("the line shows used percent and reset times with adaptive bars", () => {
	const [line, divider] = renderQuota({ usage, resets: 2 }, 120, plain, NOW);
	assert.match(line, /^Codex │ 5h 2h30m ━+ 12% │ Week 3d4h ━+ 59% │ 2 resets$/);
	assert.ok([...line].length <= 120);
	assert.equal(divider, "─".repeat(120));
});

test("low remaining turns warning then error; bars shrink to a minimum before they are dropped", () => {
	assert.equal(remainingColor(80), "muted");
	assert.equal(remainingColor(40), "warning");
	assert.equal(remainingColor(10), "error");
	const [narrow] = renderQuota({ usage }, 46, tagged, NOW);
	assert.match(narrow, /<warning>━━<dim>━━/);  // 59% used of a 4-wide bar, amber with 41% left
	assert.match(narrow, /<muted><dim>━━━━ <muted>12%/);  // 12% used of a 4-wide bar rounds to empty
	assert.match(renderQuota({ usage }, 38, tagged, NOW)[0], /^\*<muted>5h\* <muted>2h30m <muted><dim>━━━━ /);
	assert.doesNotMatch(renderQuota({ usage }, 37, tagged, NOW)[0], /━/);
});

test("reset counts warn within two weeks and become urgent within one week", () => {
	const day = 86_400_000;
	for (const [expiresIn, color] of [
		[undefined, "muted"],
		[Infinity, "muted"],
		[NaN, "muted"],
		[14 * day + 1, "muted"],
		[14 * day, "warning"],
		[10 * day, "warning"],
		[7 * day + 1, "warning"],
		[7 * day, "error"],
		[day, "error"],
		[0, "error"],
	] as const) {
		const resetExpiresAt = expiresIn === undefined ? undefined : NOW + expiresIn;
		const [line] = renderQuota({ usage, resets: 2, resetExpiresAt }, 120, tagged, NOW);
		assert.ok(line.endsWith(`<${color}>2 resets`), `expires in ${expiresIn}: ${line}`);
	}
	const view = { resets: 1, resetExpiresAt: NOW + 8 * day };
	assert.match(renderQuota(view, 40, tagged, NOW)[0], /<warning>1 reset$/);
	assert.match(renderQuota(view, 40, tagged, NOW + day)[0], /<error>1 reset$/);
	assert.doesNotMatch(renderQuota({ resets: 0, resetExpiresAt: NOW }, 40, tagged, NOW)[0], /reset/);
});

test("resets expiring within a day are painted with the gradient", () => {
	const hour = 3_600_000;
	const gradient: Paint = { ...tagged, gradient: (text) => `{gradient:${text}}` };
	const at = (remaining: number) => renderQuota({ resets: 2, resetExpiresAt: NOW + remaining }, 80, gradient, NOW)[0];
	assert.match(at(24 * hour), /\{gradient:2 resets\}$/);
	assert.match(at(hour), /\{gradient:2 resets\}$/);
	assert.match(at(0), /\{gradient:2 resets\}$/);
	assert.match(at(24 * hour + 1), /<error>2 resets$/);
	assert.match(at(8 * 24 * hour), /<warning>2 resets$/);
	assert.match(at(30 * 24 * hour), /<muted>2 resets$/);
	// Without a gradient (plain/tagged paints), a day or less falls back to the error color.
	assert.match(renderQuota({ resets: 2, resetExpiresAt: NOW + hour }, 80, tagged, NOW)[0], /<error>2 resets$/);
});

test("animation runs whenever any gradient segment can appear", () => {
	const day = 24 * 3_600_000;
	const at = (h: number) => new Date(2026, 11, 20, h).getTime();
	assert.equal(wantsGradient({ usage }, NOW), false);
	assert.equal(wantsGradient({ usage, resets: 2, resetExpiresAt: NOW + 2 * day }, NOW), false);
	assert.equal(wantsGradient({ usage, resets: 2, resetExpiresAt: NOW + day }, NOW), true);
	const nextReset = { from: at(2), through: at(8), kind: "reset" as const };
	assert.equal(wantsGradient({ usage, nextReset }, at(1)), true);
	assert.equal(wantsGradient({ usage, nextReset }, at(9)), false);
});

test("the next announced reset sits after the banked resets in local time", () => {
	const at = (hour: number, minute = 0, day = 20) => new Date(2026, 11, day, hour, minute).getTime();
	const nextReset = { from: at(2), through: at(8), kind: "reset" as const };
	const [line] = renderQuota({ usage, resets: 2, nextReset }, 120, tagged, NOW);
	assert.match(line, /<muted>2 resets<dim> │ <accent>reset 12-20 02:00–08:00$/);
	assert.equal(formatResetWindow(at(2), at(8)), "12-20 02:00–08:00");
	assert.equal(formatResetWindow(at(23, 30, 20), at(1, 0, 21)), "12-20 23:30–12-21 01:00");
	assert.equal(formatResetWindow(at(8), at(8)), "12-20 08:00");
	// The announcement is shown on its own only when there is nothing else to show.
	assert.equal(renderQuota({ nextReset }, 40, tagged, NOW)[0], "*<text>Codex*<dim> │ <accent>reset 12-20 02:00–08:00");
	// A paint with the fast-mode gradient colors the whole segment with it, accent is the fallback.
	const gradient: Paint = { ...tagged, gradient: (text) => `{gradient:${text}}` };
	assert.equal(renderQuota({ nextReset }, 40, gradient, NOW)[0], "*<text>Codex*<dim> │ {gradient:reset 12-20 02:00–08:00}");
	// Once the announced window has passed, the segment disappears before any further fetch.
	const late = new Date(2026, 11, 21, 0, 0).getTime();
	assert.doesNotMatch(renderQuota({ usage, resets: 2, nextReset }, 120, plain, late)[0], /reset 12-20/);
	assert.match(renderQuota({ usage, resets: 2, nextReset }, 120, plain, at(8))[0], /│ reset 12-20 02:00–08:00$/);
});

test("a reset-card grant is labelled separately, and narrow lines drop it before the banked count", () => {
	const at = (hour: number) => new Date(2026, 11, 20, hour).getTime();
	const card = { from: at(2), through: at(8), kind: "card" as const };
	assert.match(renderQuota({ usage, resets: 2, nextReset: card }, 120, plain, NOW)[0], /│ 2 resets │ reset card 12-20 02:00–08:00$/);
	const view = { usage, resets: 2, nextReset: { ...card, kind: "reset" as const } };
	for (let width = 1; width <= 140; width++) {
		for (const line of renderQuota(view, width, plain, NOW)) assert.ok([...line].length <= width, `width ${width}: ${line}`);
	}
	const atWidth = (width: number) => renderQuota(view, width, plain, NOW)[0];
	assert.match(atWidth(92), /│ 2 resets │ reset 12-20 02:00–08:00$/);
	assert.equal(atWidth(70), "5h 2h30m 12% │ Week 3d4h 59% │ 2 resets │ reset 12-20 02:00–08:00");
	assert.equal(atWidth(58), "5h 12% │ Week 59% │ 2 resets │ reset 12-20 02:00–08:00");
	assert.equal(atWidth(50), "5h 12% │ Week 59% │ 2 resets");
});

test("errors are shown instead of windows, and optional reset counts are omitted", () => {
	assert.equal(renderQuota({ error: "login expired — /login" }, 80, plain, NOW)[0], "Codex │ login expired — /login");
	assert.doesNotMatch(renderQuota({ usage }, 80, plain, NOW)[0], /reset|spend/);
});

test("narrower terminals drop the title first, then compact, then drop from the end, keeping Week over 5h", () => {
	const view = { usage, resets: 2 };
	for (let width = 1; width <= 140; width++) {
		for (const line of renderQuota(view, width, plain, NOW)) assert.ok([...line].length <= width, `width ${width}: ${line}`);
	}
	const at = (width: number) => renderQuota(view, width, plain, NOW)[0];
	assert.match(at(72), /^Codex │ 5h 2h30m ━+ 12% │ Week 3d4h ━+ 59% │ 2 resets$/);
	assert.match(at(70), /^Codex │ 5h 2h30m ━+ 12% │ Week 3d4h ━+ 59% │ 2 resets$/);
	assert.match(at(62), /5h 2h30m .*12% │ Week 3d4h .*59% │ 2 resets/);
	assert.match(at(50), /5h .*12% │ Week .*59% │ 2 resets/);
	assert.match(at(40), /5h .*12% │ Week .*59%/);
	assert.equal(at(25), "5h 12% │ Week 59%");
	assert.equal(at(12), "Week 59%");
	assert.equal(at(7), "");
	assert.equal(renderQuota({ error: "login expired — /login" }, 12, plain, NOW)[0], "login expir…");
});
