/**
 * AIHOT's public Codex reset calendar: announced quota resets and reset-card grants, read anonymously
 * (no API key) from https://aihot.news/api/v1/codex-resets/recent.
 *
 * AIHOT asks clients to read a reset feed at most once every 10 minutes, to poll with If-None-Match
 * (304 keeps the last view) and to accept compressed responses only (406 otherwise). We do all three.
 */

import type { Fetched } from "./shared.ts";
import type { ResetAnnouncement } from "./quota.ts";

/** AIHOT's minimum poll interval per reset feed. */
export const CALENDAR_MIN_INTERVAL_MS = 10 * 60_000;
const ENDPOINT = "https://aihot.news/api/v1/codex-resets/recent";
const REQUEST_TIMEOUT_MS = 20_000;
// No sooner than the 10-minute feed cadence after any failure.
const FAILURE_RETRY_MS = CALENDAR_MIN_INTERVAL_MS;
// AIHOT pauses rate-limited clients for an hour; without a Retry-After header we wait that long too.
const RATE_LIMIT_RETRY_MS = 60 * 60_000;
const USER_AGENT = "pi-codex-plan";

export interface CalendarView {
	/** Earliest announced reset that has not finished yet. */
	next?: ResetAnnouncement;
	/** ETag of the last successful response, for If-None-Match. */
	etag?: string;
}

interface CalendarEvent {
	status?: string;
	type?: string;
	estimate?: { from?: string | null; through?: string | null } | null;
	schedule?: { from?: string | null; through?: string | null } | null;
}

function timeOf(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Earliest announced reset whose window has not passed yet, preferring AIHOT's estimate over the
 * stricter time in the original post. Confirmed events and stale announcements are ignored.
 */
export function nextAnnouncement(payload: unknown, now = Date.now()): ResetAnnouncement | undefined {
	const events = (payload as { events?: unknown } | null)?.events;
	if (!Array.isArray(events)) return undefined;
	let next: ResetAnnouncement | undefined;
	for (const event of events as CalendarEvent[]) {
		if (event?.status !== "announced") continue;
		let from: number | undefined;
		let through: number | undefined;
		for (const window of [event.estimate, event.schedule]) {
			from = timeOf(window?.from) ?? timeOf(window?.through);
			through = timeOf(window?.through) ?? from;
			if (from !== undefined) break;
		}
		if (from === undefined || through === undefined || through < now) continue;
		const kind: ResetAnnouncement["kind"] = event.type === "reset_credit" ? "card" : "reset";
		if (!next || from < next.from || (from === next.from && kind === "reset" && next.kind === "card")) {
			next = { from, through, kind };
		}
	}
	return next;
}

/** Retry-After is either a number of seconds or an HTTP date; keep a positive cooldown. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
	if (!value) return 0;
	const seconds = Number(value.trim());
	if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
	const date = Date.parse(value);
	return Number.isFinite(date) && date > now ? date - now : 0;
}

/** Fetch the calendar, returning the previous view on failures so the line simply keeps its last value. */
export async function fetchCodexCalendar(previous?: CalendarView): Promise<Fetched<CalendarView>> {
	const headers: Record<string, string> = {
		// AIHOT only serves compressed bodies to API clients.
		"Accept-Encoding": "gzip",
		"User-Agent": USER_AGENT,
	};
	if (previous?.etag) headers["If-None-Match"] = previous.etag;

	let response: Response;
	try {
		response = await fetch(ENDPOINT, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	} catch {
		return { view: previous ?? {}, retryAt: Date.now() + FAILURE_RETRY_MS };
	}

	// Keep the old ETag only when the server answers 304; a 200 without an ETag means the old one no longer matches.
	const etag = response.headers.get("etag") ?? (response.status === 304 ? previous?.etag : undefined);
	if (response.status === 304) return { view: { next: previous?.next, etag } };
	if (response.status === 429) {
		const wait = retryAfterMs(response.headers.get("retry-after"), Date.now()) || RATE_LIMIT_RETRY_MS;
		return { view: previous ?? {}, retryAt: Date.now() + wait };
	}
	if (!response.ok) return { view: previous ?? {}, retryAt: Date.now() + FAILURE_RETRY_MS };

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		return { view: previous ?? {}, retryAt: Date.now() + FAILURE_RETRY_MS };
	}
	return { view: { next: nextAnnouncement(payload, Date.now()), etag } };
}
