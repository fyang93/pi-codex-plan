import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchCodexCalendar, nextAnnouncement, retryAfterMs } from "../src/aihot.ts";

const NOW = Date.parse("2026-12-19T08:00:00Z");
const estimate = { from: "2026-12-19T18:00:00Z", through: "2026-12-20T00:00:00Z" };
const event = (overrides: Record<string, unknown> = {}) => ({ status: "announced", type: "direct_reset", estimate, ...overrides });
const expected = { from: Date.parse(estimate.from), through: Date.parse(estimate.through), kind: "reset" as const };

test("only upcoming announcements count, earliest first, estimate before schedule", () => {
	assert.equal(nextAnnouncement({ events: [] }, NOW), undefined);
	assert.equal(nextAnnouncement({ credits: [] }, NOW), undefined);
	assert.equal(nextAnnouncement(null, NOW), undefined);
	// Confirmed events and windows that already passed are ignored.
	assert.equal(nextAnnouncement({ events: [
		event({ status: "confirmed" }),
		event({ estimate: { from: "2026-12-19T01:00:00Z", through: "2026-12-19T02:00:00Z" } }),
	] }, NOW), undefined);
	// Without an estimate, the time stated in the original post is used.
	assert.deepEqual(nextAnnouncement({ events: [
		event({ estimate: null, schedule: { from: "2026-12-19T17:00:00Z", through: "2026-12-19T17:00:00Z" } }),
	] }, NOW), { from: Date.parse("2026-12-19T17:00:00Z"), through: Date.parse("2026-12-19T17:00:00Z"), kind: "reset" });
	// Earliest upcoming wins; a reset wins a tie with a reset-card grant.
	assert.deepEqual(nextAnnouncement({ events: [
		event(),
		event({ type: "reset_credit", estimate: { from: "2026-12-19T12:00:00Z", through: "2026-12-19T13:00:00Z" } }),
	] }, NOW), { from: Date.parse("2026-12-19T12:00:00Z"), through: Date.parse("2026-12-19T13:00:00Z"), kind: "card" });
	assert.equal(nextAnnouncement({ events: [
		event({ type: "reset_credit" }),
		event(),
	] }, NOW)?.kind, "reset");
});

test("fetch sends gzip headers, conditional requests and backs off on 304, 429 and failures", async (t) => {
	t.mock.method(Date, "now", () => NOW);
	const requests: Array<Record<string, string>> = [];
	let respond: () => Response = () => new Response(JSON.stringify({ events: [event()] }), { headers: { ETag: '"e1"' } });
	t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
		requests.push((init?.headers ?? {}) as Record<string, string>);
		return respond();
	});

	const first = await fetchCodexCalendar();
	assert.equal(requests[0]["Accept-Encoding"], "gzip");
	assert.equal(requests[0]["If-None-Match"], undefined);
	assert.deepEqual(first.view.next, expected);
	assert.equal(first.view.etag, '"e1"');
	assert.equal(first.retryAt, undefined);


	respond = () => new Response(JSON.stringify({ events: [] }));
	const noEtag = await fetchCodexCalendar(first.view);
	assert.equal(requests[requests.length - 1]["If-None-Match"], '"e1"');
	assert.equal(noEtag.view.next, undefined);
	assert.equal(noEtag.view.etag, undefined);

	respond = () => new Response("not json", { status: 200 });
	const garbled = await fetchCodexCalendar(first.view);
	assert.deepEqual(garbled.view, first.view);
	assert.equal(garbled.retryAt, NOW + 600_000);

	respond = () => new Response(null, { status: 304 });
	const unchanged = await fetchCodexCalendar(first.view);
	assert.equal(requests[requests.length - 1]["If-None-Match"], '"e1"');
	assert.deepEqual(unchanged.view.next, expected);
	assert.equal(unchanged.view.etag, '"e1"');
	assert.equal(unchanged.retryAt, undefined);

	respond = () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
	const limited = await fetchCodexCalendar(first.view);
	assert.deepEqual(limited.view, first.view);
	assert.equal(limited.retryAt, NOW + 120_000);

	// An HTTP-date Retry-After and a missing one both keep the cooldown at or beyond AIHOT's hour.
	respond = () => new Response("slow down", { status: 429, headers: { "Retry-After": new Date(NOW + 900_000).toUTCString() } });
	assert.equal((await fetchCodexCalendar(first.view)).retryAt, NOW + 900_000);
	respond = () => new Response("slow down", { status: 429 });
	assert.equal((await fetchCodexCalendar(first.view)).retryAt, NOW + 60 * 60_000);
	assert.equal(retryAfterMs("soon", NOW), 0);
	assert.equal(retryAfterMs(new Date(NOW - 1000).toUTCString(), NOW), 0);

	respond = () => new Response("gzip please", { status: 406 });
	const rejected = await fetchCodexCalendar(first.view);
	assert.deepEqual(rejected.view, first.view);
	assert.equal(rejected.retryAt, NOW + 600_000);

	respond = () => { throw new Error("offline"); };
	const offline = await fetchCodexCalendar(first.view);
	assert.deepEqual(offline.view, first.view);
	assert.equal(offline.retryAt, NOW + 600_000);
});
