/**
 * Quota line: the ChatGPT/Codex rate-limit windows in the style of pi-sub-bar, plus banked resets and the
 * post-redeem countdown. Pure rendering, so it can be tested without pi.
 */

import type { ApiCredits } from "./credits.ts";

export interface RateLimitWindow {
	used_percent?: number;
	limit_window_seconds?: number;
	reset_after_seconds?: number;
	reset_at?: number;
}

export interface UsageResponse {
	plan_type?: string;
	account_id?: string;
	rate_limit?: {
		primary_window?: RateLimitWindow | null;
		secondary_window?: RateLimitWindow | null;
	} | null;
}

/** Announced Codex reset from AIHOT's public calendar, already converted to epoch milliseconds. */
export interface ResetAnnouncement {
	/** Start of the announced window. */
	from: number;
	/** End of the announced window; equal to `from` for a single point in time. */
	through: number;
	/** Quota reset, or a reset-card grant. */
	kind: "reset" | "card";
}

export interface QuotaView {
	usage?: UsageResponse;
	apiCredits?: ApiCredits;
	/** Banked resets still available. */
	resets?: number;
	/** Earliest available reset expiry, in epoch milliseconds. */
	resetExpiresAt?: number;
	/** Next announced Codex quota reset from AIHOT's reset calendar. */
	nextReset?: ResetAnnouncement;
	error?: string;
}

/** Theme colors this line uses; matches pi's theme.fg names. */
export type Color = "text" | "muted" | "dim" | "warning" | "error" | "accent";
export interface Paint {
	fg(color: Color, text: string): string;
	bold(text: string): string;
	codexTitle?(): string;
	/** Optional moving-logo gradient for the announced reset; falls back to the accent color. */
	gradient?(text: string): string;
	/** Optional background tint for the unfilled track of a progress bar (and behind `▌` / `┃`). */
	track?(text: string): string;
}

export const WARNING_AT_MS = 24 * 3600 * 1000;
export const URGENT_AT_MS = 2 * 3600 * 1000;
/** Within a day, the reset count is painted with the fast-mode gradient instead of a flat color. */
export const EMPHASIS_AT_MS = 24 * 3600 * 1000;
const MIN_BAR = 4;

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days}d${hours > 0 ? `${hours}h` : ""}`;
	if (hours > 0) return `${hours}h${minutes > 0 ? `${minutes}m` : ""}`;
	return `${minutes}m`;
}

/** pi-sub-bar's Codex labels: 5h, Day, Week. */
export function windowLabel(seconds?: number): string {
	const hours = Math.round((seconds ?? 0) / 3600);
	if (hours >= 144) return "Week";
	if (hours >= 24) return "Day";
	return `${hours}h`;
}

/** Shortest window first, as in pi-sub-bar: 5h, then Week. */
export function windows(usage?: UsageResponse): RateLimitWindow[] {
	return [usage?.rate_limit?.primary_window, usage?.rate_limit?.secondary_window]
		.filter((window): window is RateLimitWindow => Boolean(window) && typeof window?.used_percent === "number")
		.sort((a, b) => (a.limit_window_seconds ?? 0) - (b.limit_window_seconds ?? 0));
}

/** Remaining-percent color, pi-sub-bar's base-warning-error scheme. */
export function remainingColor(remaining: number): Color {
	return remaining < 25 ? "error" : remaining < 50 ? "warning" : "muted";
}

export type BarStyle = "block" | "line";

/** Plain-text segments (no color codes), so widths can be measured before painting. */
interface Segment {
	plain: string;
	paint: (paint: Paint, barWidth: number, barStyle: BarStyle) => string;
	bar?: number;
}

/** How much of the line to show; renderQuota tries these from fullest to tightest. */
interface Detail {
	title: boolean;
	bar: boolean;
	resetTime: boolean;
	resets: boolean;
	api?: "balance" | "summary" | "compact" | "hidden";
	/** Next announced reset; dropped before the banked reset count. */
	nextReset: boolean;
	/** Windows shown, longest last: 2 is 5h and Week, 1 is Week alone. */
	windows: number;
}

/** Drop the title first, then compact, then drop from the end of the line, except that Week outlasts 5h. */
const DETAILS: Detail[] = [
	{ title: true, bar: true, resetTime: true, resets: true, nextReset: true, windows: 2 },
	{ title: false, bar: true, resetTime: true, resets: true, nextReset: true, windows: 2 },
	{ title: false, bar: true, resetTime: true, resets: true, nextReset: true, windows: 2, api: "balance" },
	{ title: false, bar: true, resetTime: true, resets: true, nextReset: true, windows: 2, api: "summary" },
	{ title: false, bar: false, resetTime: true, resets: true, nextReset: true, windows: 2 },
	{ title: false, bar: false, resetTime: false, resets: true, nextReset: true, windows: 2 },
	{ title: false, bar: false, resetTime: false, resets: true, nextReset: false, windows: 2 },
	{ title: false, bar: false, resetTime: false, resets: false, nextReset: false, windows: 2 },
	{ title: false, bar: false, resetTime: false, resets: false, nextReset: false, windows: 2, api: "compact" },
	{ title: false, bar: false, resetTime: false, resets: false, nextReset: false, windows: 2, api: "hidden" },
	{ title: false, bar: false, resetTime: false, resets: false, nextReset: false, windows: 1, api: "hidden" },
];

/** Elapsed fraction of a rate-limit window, clamped to [0, 1]. */
function elapsedRatio(window: RateLimitWindow, now: number): number | undefined {
	if (typeof window.limit_window_seconds !== "number" || window.limit_window_seconds <= 0) return undefined;
	if (typeof window.reset_at !== "number" || !Number.isFinite(window.reset_at)) return undefined;
	const total = window.limit_window_seconds * 1000;
	const remaining = window.reset_at * 1000 - now;
	return Math.max(0, Math.min(1, (total - remaining) / total));
}

/** Thin `pi-sub-bar` line bar (`━`) with an optional `┃` elapsed-time pace marker. */
function renderLineBar(paint: Paint, color: Color, used: number, barWidth: number, pace?: number): string {
	const filled = Math.round((used / 100) * barWidth);
	const marker = pace === undefined ? -1 : Math.min(barWidth - 1, Math.max(0, Math.round(pace * (barWidth - 1))));
	let result = "";
	let runColor: Color | undefined;
	let runText = "";
	const flush = () => {
		if (!runText) return;
		result += runColor ? paint.fg(runColor, runText) : runText;
		runText = "";
	};
	for (let i = 0; i < barWidth; i++) {
		const isMarker = i === marker;
		const ch = isMarker ? "┃" : "━";
		const chColor: Color = isMarker ? "text" : i < filled ? color : "dim";
		if (chColor !== runColor) {
			flush();
			runColor = chColor;
		}
		runText += ch;
	}
	flush();
	return result;
}

/** Claude Code-style block bar (`█`/`▌` on a tinted track) with an optional `┃` elapsed-time pace marker. */
function renderBar(paint: Paint, color: Color, used: number, barWidth: number, pace?: number, style: BarStyle = "block"): string {
	if (style === "line") return renderLineBar(paint, color, used, barWidth, pace);
	const halfUnits = Math.round((used / 100) * barWidth * 2);
	const fullCells = Math.floor(halfUnits / 2);
	const hasHalf = halfUnits % 2 === 1;
	const marker = pace === undefined ? -1 : Math.min(barWidth - 1, Math.max(0, Math.round(pace * (barWidth - 1))));
	let result = "";
	let runColor: Color | undefined;
	let runTrack = false;
	let runText = "";
	const flush = () => {
		if (!runText) return;
		const painted = runColor ? paint.fg(runColor, runText) : runText;
		result += runTrack && paint.track ? paint.track(painted) : painted;
		runText = "";
	};
	for (let i = 0; i < barWidth; i++) {
		let ch: string;
		let chColor: Color | undefined;
		let chTrack = true;
		if (i === marker) {
			ch = "┃";
			chColor = "dim";
		} else if (i < fullCells) {
			ch = "█";
			chColor = color;
			chTrack = false;
		} else if (i === fullCells && hasHalf) {
			ch = "▌";
			chColor = color;
		} else {
			ch = " ";
			chColor = undefined;
		}
		if (chColor !== runColor || chTrack !== runTrack) {
			flush();
			runColor = chColor;
			runTrack = chTrack;
		}
		runText += ch;
	}
	flush();
	return result;
}

/** Window segment: bold title, plain reset time, block bar with elapsed-time pace marker, and used percent. */
function windowSegment(window: RateLimitWindow, now: number, detail: Detail): Segment {
	const label = windowLabel(window.limit_window_seconds);
	const reset = detail.resetTime && typeof window.reset_at === "number" ? formatDuration(window.reset_at * 1000 - now) : "";
	return progressSegment(label, reset, window.used_percent ?? 0, detail.bar, "", elapsedRatio(window, now));
}

function progressSegment(label: string, reset: string, percent: number, showBar: boolean, balance = "", pace?: number): Segment {
	const used = Math.max(0, Math.min(100, Math.round(percent)));
	const color = remainingColor(100 - used);
	const pct = `${used}%${balance ? " " + balance : ""}`;
	return {
		plain: `${label}${reset ? ` ${reset}` : ""}${showBar ? " " : ""} ${pct}`, // the bar sits before the percent
		bar: showBar ? used : undefined,
		paint: (paint, barWidth, barStyle) => {
			const bar = showBar ? `${renderBar(paint, color, used, barWidth, pace, barStyle)} ` : "";
			const head = paint.bold(paint.fg(color, label)) + (reset ? ` ${paint.fg(color, reset)}` : "");
			return `${head} ${bar}${paint.fg(color, pct)}`;
		},
	};
}

function textSegment(text: string, color: Color): Segment {
	return { plain: text, paint: (paint) => paint.fg(color, text) };
}

const two = (value: number) => String(value).padStart(2, "0");
const localDay = (ms: number) => { const date = new Date(ms); return `${two(date.getMonth() + 1)}-${two(date.getDate())}`; };
const localTime = (ms: number) => { const date = new Date(ms); return `${two(date.getHours())}:${two(date.getMinutes())}`; };

/** Whether any segment on the line uses the moving gradient at `now`, so the widget must animate. */
export function wantsGradient(view: QuotaView, now = Date.now()): boolean {
	if (view.nextReset && view.nextReset.through >= now) return true;
	return Boolean(view.resets) && (view.resetExpiresAt ?? Infinity) - now <= EMPHASIS_AT_MS;
}

/** Local-time reset window, e.g. "12-20 02:00–08:00" or "12-20 23:00–12-21 01:00". */
export function formatResetWindow(from: number, through: number): string {
	const start = `${localDay(from)} ${localTime(from)}`;
	if (through <= from) return start;
	const end = localDay(through) === localDay(from) ? localTime(through) : `${localDay(through)} ${localTime(through)}`;
	return `${start}–${end}`;
}

const usd = (cents: number) => "$" + (cents / 100).toFixed(2);
const shortUsd = (cents: number) => usd(cents).replace(/\.00$/, "");

/** Sum the same unexpired grants on both sides of the ratio. Old imports may lack issued amounts. */
function creditTotals(credits: ApiCredits, now: number) {
	const { snapshot, expiresAt } = credits;
	if (!snapshot) return { total: 0, issued: 0, next: expiresAt, expiring: 0 };
	const active = snapshot.grants.filter(g => g.expiresAt === null || g.expiresAt > now);
	const total = active.reduce((sum, g) => sum + g.cents, 0);
	const issued = active.every(g => g.issuedCents !== undefined)
		? active.reduce((sum, g) => sum + g.issuedCents!, 0) : 0;
	// With nothing left at risk, count down the benefit period, not an unrelated spent grant.
	const next = total ? Math.min(...active.filter(g => g.cents > 0).map(g => g.expiresAt ?? Infinity)) : expiresAt;
	const expiring = active.reduce((sum, g) => sum + (g.expiresAt === next ? g.cents : 0), 0);
	return { total, issued, next, expiring };
}

/** The timestamp belongs to the balance, not to the automatic refresh of the subscription. */
export function apiSegment(credits: ApiCredits, now: number, mode: "details" | "bar" | "balance" | "summary" | "compact" = "details"): Segment {
	const { snapshot, expiresAt } = credits;
	if (expiresAt <= now) return textSegment("Credit expired", "error");
	if (credits.stale && mode !== "details") return textSegment("Credit ?", "warning");
	const { total, issued, next, expiring } = creditTotals(credits, now);
	const remaining = next - now;
	const color = remaining <= WARNING_AT_MS ? "error" : remaining <= 7 * 86_400_000 ? "warning" : "muted";
	const partial = Number.isFinite(next) && expiring < total;
	if (mode === "details") {
		const label = snapshot ? `API credits ${usd(total)} as of ${localDay(snapshot.checkedAt)} ${localTime(snapshot.checkedAt)}`
			: "API credits ?";
		if (credits.stale && snapshot) return textSegment(label + " (stale)", "warning");
		if (snapshot && !total) return textSegment(label, "dim");
		if (!Number.isFinite(next)) return textSegment(label, "muted");
		const time = next === expiresAt ? " " + localTime(next) : "";
		return textSegment(`${label}${partial ? " " + usd(expiring) : ""} exp ${localDay(next)}${time}`, color);
	}

	const label = snapshot ? shortUsd(total) : "Credit ?";
	const compact = textSegment(label, snapshot && !total ? "dim" : "muted");
	if (mode === "compact") return compact;
	// Only the subscription grant has an exact deadline; other grants have a date only.
	const when = !Number.isFinite(next) ? "" : next !== expiresAt ? localDay(next).replace("-", "/")
		: remaining < 60_000 ? "<1m" : formatDuration(remaining);
	const expiry = partial ? shortUsd(expiring) + (next === expiresAt ? " in " : " exp ") + when : when;
	if (issued && (mode === "bar" || mode === "balance")) {
		const balance = mode === "bar" ? `${label}/${shortUsd(issued)}` : label;
		return progressSegment("Credit", expiry, (issued - total) * 100 / issued, true, balance);
	}
	if (!expiry || (snapshot && !total)) return compact;
	return {
		plain: `${label} (${expiry})`,
		paint: paint => paint.fg("muted", label) + " " + paint.fg(color, `(${expiry})`),
	};
}

function isExhausted(credits: ApiCredits, now: number): boolean {
	return Boolean(credits.snapshot && !credits.stale && credits.expiresAt > now
		&& creditTotals(credits, now).total === 0);
}

function segmentsFor(view: QuotaView, detail: Detail, now: number): Segment[] {
	const segments: Segment[] = [];
	if (detail.title) segments.push({ plain: "Codex", paint: (paint) => paint.bold(paint.codexTitle?.() ?? paint.fg("text", "Codex")) });
	if (view.error) segments.push(textSegment(view.error, "dim"));
	for (const window of windows(view.usage).slice(-detail.windows)) segments.push(windowSegment(window, now, detail));
	if (view.apiCredits && detail.api !== "hidden" && !isExhausted(view.apiCredits, now)) {
		segments.push(apiSegment(view.apiCredits, now, detail.api ?? (detail.bar ? "bar" : "summary")));
	}
	if (detail.resets && view.resets) {
		const remaining = (view.resetExpiresAt ?? Infinity) - now;
		const text = `${view.resets} reset${view.resets === 1 ? "" : "s"}`;
		if (remaining <= EMPHASIS_AT_MS) {
			segments.push({ plain: text, paint: (paint) => paint.gradient?.(text) ?? paint.fg("error", text) });
		} else {
			const color = remaining <= 7 * 86_400_000 ? "error" : remaining <= 14 * 86_400_000 ? "warning" : "muted";
			segments.push(textSegment(text, color));
		}
	}
	// Hide an announcement whose window has passed even before the next calendar fetch drops it.
	if (detail.nextReset && view.nextReset && view.nextReset.through >= now) {
		const label = view.nextReset.kind === "reset" ? "reset" : "reset card";
		const text = `${label} ${formatResetWindow(view.nextReset.from, view.nextReset.through)}`;
		segments.push({ plain: text, paint: (paint) => paint.gradient?.(text) ?? paint.fg("accent", text) });
	}
	return segments;
}

const DIVIDER = " │ ";
const textWidth = (segments: Segment[]) =>
	segments.reduce((sum, segment) => sum + [...segment.plain].length, 0) + DIVIDER.length * Math.max(0, segments.length - 1);
const barCount = (segments: Segment[]) => segments.filter((segment) => segment.bar !== undefined).length;
const minWidth = (segments: Segment[]) => textWidth(segments) + barCount(segments) * MIN_BAR;

/**
 * One line fitting `width` (pi refuses wider lines): the fullest detail that fits, with bars sharing
 * whatever width the text leaves. When nothing fits, an error is cut short, otherwise the line is empty.
 */
export function renderQuota(view: QuotaView, width: number, paint: Paint, now = Date.now(), barStyle: BarStyle = "block"): string[] {
	const error = view.error && [...view.error];
	let segments: Segment[] = [];
	for (const detail of DETAILS) {
		const candidate = segmentsFor(view, detail, now);
		if (minWidth(candidate) <= width) {
			segments = candidate;
			break;
		}
	}
	if (!segments.length && error && width > 1) segments = [textSegment(`${error.slice(0, width - 1).join("")}…`, "dim")];
	const bars = barCount(segments);
	const barWidth = bars ? Math.max(MIN_BAR, Math.floor((width - textWidth(segments)) / bars)) : 0;
	const line = segments.map((segment) => segment.paint(paint, barWidth, barStyle)).join(paint.fg("dim", DIVIDER));
	return [line, paint.fg("dim", "─".repeat(Math.max(1, width)))]; // pi-sub-bar's bottom divider
}
