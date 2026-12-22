import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import extension from "../src/index.ts";
import { formatResetWindow } from "../src/quota.ts";

async function setup(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "codex-plan-test-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	await writeFile(join(dir, "auth.json"), JSON.stringify({ "openai-codex": { access: "test-token", accountId: "acct" } }));
	t.after(async () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(dir, { recursive: true, force: true });
	});
	let now = Date.parse("2026-11-10T00:00:00Z");
	let used = 38;
	let poll: () => void;
	t.mock.method(Date, "now", () => now);
	let calendar: unknown = { schemaVersion: 1, events: [] };
	const aihotHeaders: Array<Record<string, string>> = [];
	let respond: (url: string, init?: RequestInit) => Response | Promise<Response> = (url) => {
		if (url.startsWith("https://aihot.news/")) {
			return new Response(JSON.stringify(calendar), { headers: { ETag: '"calendar-1"' } });
		}
		return new Response(JSON.stringify(url.endsWith("/wham/usage")
			? { plan_type: "pro", rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18_000, reset_after_seconds: 3600 } } }
			: { credits: [] }));
	};
	const fetchMock = t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
		if (url.startsWith("https://aihot.news/")) aihotHeaders.push((init?.headers ?? {}) as Record<string, string>);
		return respond(url, init);
	});
	let providerAuth: (() => Promise<{ auth: { apiKey?: string } } | undefined>) | undefined;
	const animations: Array<() => void> = [];
	let renders = 0;
	t.mock.method(globalThis, "setInterval", (callback: () => void, ms?: number) => {
		if (ms === 50) animations.push(callback);
		else poll = callback;
		return { unref() {} };
	});
	t.mock.method(globalThis, "clearInterval", () => {});
	const settle = () => new Promise(resolve => setTimeout(resolve, 30));
	// Each call is one pi session; all of them share the agent directory, the clock and the backend.
	const session = (paste?: string) => {
		const handlers = new Map();
		const commands = new Map();
		extension({
			on: (name, handler) => handlers.set(name, handler),
			registerCommand: (name, command) => commands.set(name, command),
		} as any);
		let choice = paste ? "Import table" : "Check balance";
		let widget: string[] | undefined;
		let tick: () => void;
		const notifications: string[] = [];
		let closed = false;
		let staleReads = 0;
		const ui = {
			theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			setWidget: (_key: string, factory: any) => {
				widget = factory?.({ requestRender: () => { renders++; } })?.render(160);
			},
			select: async (_title: string, options: string[]) => {
				assert.ok(options.includes(choice));
				return choice;
			},
			editor: async () => paste,
			notify: (message: string) => notifications.push(message),
		};
		const ctx = {
			hasUI: true,
			modelRegistry: { getProviderAuth: async () => providerAuth?.() },
			get ui() {
				if (closed) {
					staleReads++;
					throw new Error("stale ctx.ui after session replacement");
				}
				return ui;
			},
		};
		return {
			ui,
			staleReads: () => staleReads,
			shutdown: async () => {
				await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
				closed = true;
			},
			choose: (value: string) => { choice = value; },
			completions: () => commands.get("codex").getArgumentCompletions("").map((item: { value: string }) => item.value),
			widget: () => widget,
			request: (provider: string, api: string) => handlers.get("before_provider_request")({ payload: { stream: true } }, { model: { provider, api } }),
			notifications,
			start: async () => { await handlers.get("session_start")({}, ctx); tick = poll; await settle(); },
			turn: async () => { handlers.get("agent_end")({}, ctx); await settle(); },
			tick: async () => { tick(); await settle(); },
			command: (args = "") => commands.get("codex").handler(args, ctx),
		};
	};
	return {
		session,
		dir,
		advance: (ms: number) => { now += ms; },
		now: () => now,
		use: (percent: number) => { used = percent; },
		respond: (handler: typeof respond) => { respond = handler; },
		calendar: (payload: unknown) => { calendar = payload; },
		aihotHeaders: () => aihotHeaders,
		// 50ms widget animation timers registered so far, and how many frames they asked to render.
		animations: () => animations.length,
		tickAnimation: () => animations.at(-1)?.(),
		renders: () => renders,
		setProviderAuth: (handler: typeof providerAuth) => { providerAuth = handler; },
		// One refresh is two backend requests: usage and reset credits.
		refreshes: () => fetchMock.mock.calls.filter((call) => String(call.arguments[0]).startsWith("https://chatgpt.com/")).length / 2,
	};
}

test("a refresh finishing after reload leaves the old widget cleared", async t => {
	const app = await setup(t);
	const old = app.session();
	const gate = Promise.withResolvers<void>();
	app.respond(async url => {
		await gate.promise;
		return Response.json(url.endsWith("/wham/usage") ? { plan_type: "pro" } : { credits: [] });
	});
	await old.start();
	assert.equal(app.refreshes(), 1);
	await old.shutdown();
	gate.resolve();
	const next = app.session();
	await next.start();
	await t.waitFor(() => assert.ok(next.widget()));
	assert.equal(old.widget(), undefined);
	assert.equal(old.staleReads(), 0);
});

test("a broken widget update cannot kill background polling", async t => {
	const app = await setup(t);
	const s = app.session();
	const failure = t.mock.method(s.ui, "setWidget", () => { throw new Error("widget unavailable"); });
	await s.start();
	assert.equal(failure.mock.callCount(), 1);
	failure.mock.restore();
	await s.tick();
	assert.match(s.widget()![0], /38%/);
});

test("a failed background notification is contained even if the warning also fails", async t => {
	const app = await setup(t);
	const s = app.session();
	await s.start();
	await writeFile(join(app.dir, "codex-plan-chrome"), "browse:0000000000000000");
	const failure = t.mock.method(s.ui, "notify", () => { throw new Error("notification unavailable"); });
	await s.command();
	await t.waitFor(() => assert.ok(failure.mock.callCount() > 0));
});

test("Platform login returns before the backend, ignores duplicates and can be cancelled", async t => {
	const app = await setup(t);
	const s = app.session();
	await s.start();
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	await writeFile(join(app.dir, "codex-plan-chrome"), "browse:0000000000000000");
	app.respond(async url => {
		await gate;
		return Response.json(url.endsWith("/wham/usage") ? { account_id: "acct" } : { credits: [] });
	});
	try {
		const result = await Promise.race([
			s.command("credits").then(() => "returned"),
			new Promise(resolve => setTimeout(() => resolve("blocked"), 100)),
		]);
		assert.equal(result, "returned");
		assert.deepEqual(s.completions(), ["credits", "fast", "reset"]);
		s.choose("Keep checking");
		await s.command("credits");
		assert.equal(s.notifications.filter(n => n.includes("Checking Platform")).length, 1);
		s.choose("Cancel check");
		await s.command("credits");
		assert.match(s.notifications.at(-1)!, /Cancelled/);
	} finally {
		release();
		await s.turn();
	}
	assert.match(s.notifications.at(-1)!, /Cancelled/);
});

test("imports only the linked period, shares the timestamp, and clears on org change or query failure", async t => {
	const app = await setup(t);
	let org = "org-1";
	let expires = "2026-11-24T12:00:47Z";
	let failed = false;
	let links = 0;
	app.respond((url) => {
		if (url.includes("/benefits/")) {
			if (failed) return new Response("", { status: 403 });
			return Response.json({ benefit: { currency: "USD", expires_at: expires, period_credit_amount_usd: "100" } });
		}
		if (url.includes("/product-account-links/")) {
			links++;
			return Response.json({ links: [{ source_account_id: "acct", destination_type: "api_org", state: "active", destination_account_id: org }] });
		}
		if (url.endsWith("/wham/usage")) return Response.json({ account_id: "acct", credits: { balance: "0" } });
		return Response.json({ credits: [] });
	});
	const s = app.session("Received State Balance Expires\nOct 24, 2026 Available $73.25 / $100.00 Nov 24, 2026");
	await s.start();
	assert.doesNotMatch(s.widget()![0], /Credit/);
	await s.command("credits");
	assert.doesNotMatch(s.widget()![0], /Credit|73\.25/);
	assert.match(s.notifications.at(-1)!, /API credits \$73\.25 as of/);
	const count = links;
	const second = app.session();
	await second.start();
	assert.equal(links, count);
	assert.equal(second.widget()![0], s.widget()![0]);
	const saved = await readFile(join(app.dir, "codex-plan-api-credits.json"), "utf8");
	assert.doesNotMatch(saved, /acct|org-1|test-token|Received/);
	const legacy = JSON.parse(saved);
	assert.equal(legacy.grants[0].issuedCents, 10000);
	delete legacy.grants[0].issuedCents;
	await writeFile(join(app.dir, "codex-plan-api-credits.json"), JSON.stringify(legacy));
	await second.command();
	assert.equal(second.widget()![0], s.widget()![0]);
	assert.doesNotMatch(second.notifications.at(-1)!, /credits|73\.25/i);
	org = "org-2";
	await second.command();
	assert.doesNotMatch(second.widget()![0], /Credit|73\.25/);
	org = "org-1";
	expires = "2026-12-24T12:00:47Z";
	await second.command();
	assert.doesNotMatch(second.widget()![0], /Credit|73\.25/);
	failed = true;
	await s.command();
	assert.doesNotMatch(s.widget()![0], /Credit|73.25|login expired/);
});

async function spentSession(t: TestContext) {
	const app = await setup(t);
	const native = join(app.dir, "git/github.com/norepfy/pi-browse/native");
	await mkdir(native, { recursive: true });
	const client = join(native, "client.mjs");
	await writeFile(client, `
		export let calls = 0;
		export let table;
		export function set(value) { table = value; }
		export function request() { calls++; return table; }
	`);
	const chrome = await import(client);
	const header = "Received State Balance Expires\n";
	const spent = header + "Oct 24, 2026 Inactive $0.00 / $100.00 Nov 24, 2026";
	chrome.set(spent);
	let expires = "2026-11-24T12:00:00Z";
	let usage = 0;
	app.respond(url => {
		if (url.includes("/benefits/")) return Response.json({ benefit: { currency: "USD", expires_at: expires, period_credit_amount_usd: "100" } });
		if (url.includes("/product-account-links/")) return Response.json({ links: [
			{ source_account_id: "acct", destination_type: "api_org", state: "active", destination_account_id: "org-1" },
		] });
		if (url.endsWith("/wham/usage")) return Response.json({ account_id: "acct",
			rate_limit: { primary_window: { used_percent: ++usage, limit_window_seconds: 18_000 } } });
		if (url.endsWith("/consume")) return Response.json({ code: "reset" });
		if (url.endsWith("/rate-limit-reset-credits")) return Response.json({ credits: [{ id: "card", status: "available" }] });
		return Response.json({ credits: [] });
	});
	const first = app.session();
	await first.start();
	first.choose("Connect Chrome");
	await first.command("credits");
	await t.waitFor(() => assert.match(first.widget()![0], /100% \$0\/\$100/));
	assert.equal(chrome.calls, 1);
	return { app, first, chrome, header, spent, usage: () => usage, renew: () => { expires = "2026-12-24T12:00:00Z"; } };
}

test("spent grants stay visible across sessions and quota resets without rechecking Chrome", async t => {
	const { app, first, chrome, usage } = await spentSession(t);
	const checkedAt = app.now();
	const initialUsage = usage();

	app.advance(8 * 60_000);
	await first.tick();
	assert.match(first.widget()![0], /Credit 14d11h ━+ 100% \$0\/\$100/);
	app.advance(60_000);
	const second = app.session();
	await second.start();
	app.advance(60_000);
	await second.turn();
	assert.equal(usage(), initialUsage + 3);
	assert.match(second.widget()![0], new RegExp("5h ━+ " + usage() + "%"));
	assert.match(second.widget()![0], /100% \$0\/\$100/);
	assert.equal(chrome.calls, 1);
	const saved = JSON.parse(await readFile(join(app.dir, "codex-plan-usage.json"), "utf8"));
	assert.equal(saved.view.apiCredits.snapshot.checkedAt, checkedAt);

	t.mock.method(first.ui, "select", async (_title: string, options: string[]) => options.at(-1));
	await first.command("reset");
	assert.equal(first.notifications.at(-1), "Reset applied.");
	assert.equal(usage(), initialUsage + 4);
	assert.equal(chrome.calls, 1);
});

test("/codex detects a top-up and resumes automatic balance checks", async t => {
	const { app, first, chrome, spent } = await spentSession(t);
	chrome.set(spent + "\nNov 10, 2026 Available $5.00 / $5.00 -");
	await first.command();
	await t.waitFor(() => assert.match(first.widget()![0], /\$5\/\$105/));
	assert.equal(chrome.calls, 2);
	chrome.set(spent);
	app.advance(60_000);
	await first.turn();
	assert.equal(chrome.calls, 3);
	assert.match(first.widget()![0], /100% \$0\/\$100/);
});

test("renewal resumes checks even if the new grant hasn't posted yet", async t => {
	const { app, first, chrome, header, renew } = await spentSession(t);
	renew();
	app.advance(60_000);
	await first.turn();
	assert.equal(chrome.calls, 2);
	chrome.set(header + "Nov 24, 2026 Available $100.00 / $100.00 Dec 24, 2026");
	app.advance(60_000);
	await first.turn();
	assert.match(first.widget()![0], /\$100\/\$100/);
	assert.equal(chrome.calls, 3);
});

test("a failed Check balance hides a cached zero and retries next turn", async t => {
	const { app, first, chrome, header } = await spentSession(t);
	chrome.set("unreadable");
	first.choose("Check balance");
	await first.command("credits");
	await t.waitFor(() => assert.match(first.notifications.at(-1)!, /Could not verify/));
	assert.doesNotMatch(first.widget()![0], /\$0/);
	chrome.set(header + "Oct 24, 2026 Available $1.00 / $100.00 Nov 24, 2026");
	app.advance(60_000);
	await first.turn();
	assert.match(first.widget()![0], /\$1\/\$100/);
});

test("fast toggles the animated title and priority tier without fetching quota", async (t) => {
	const app = await setup(t);
	const s = app.session();
	await s.start();
	const standard = s.widget()![0];
	assert.equal(app.animations(), 0);
	await s.command("fast");
	const animated = s.widget()![0];
	assert.match(animated, /\x1b\[38;2;/);
	assert.ok(app.animations() > 0, "the fast title starts the animation timer");
	assert.equal(animated.replace(/\x1b\[[0-9;]+m/g, ""), standard);
	assert.deepEqual(s.request("openai-codex", "openai-codex-responses"), { stream: true, service_tier: "priority" });
	assert.equal(s.request("other", "openai-responses"), undefined);
	await s.command("fast");
	assert.equal(s.request("openai", "openai-responses"), undefined);
	assert.equal(s.widget()![0], standard);
	assert.equal(app.refreshes(), 1);
});

test("fast mode persists across new sessions, including when disabled", async (t) => {
	const app = await setup(t);
	const first = app.session();
	await first.start();
	await first.command("fast");
	assert.deepEqual(JSON.parse(await readFile(join(app.dir, "codex-plan-settings.json"), "utf8")), { fast: true });
	const second = app.session();
	await second.start();
	assert.deepEqual(second.request("openai", "openai-responses"), { stream: true, service_tier: "priority" });
	assert.match(second.widget()![0], /\x1b\[38;2;/);
	await second.command("fast");
	const third = app.session();
	await third.start();
	assert.equal(third.request("openai", "openai-responses"), undefined);
	assert.deepEqual(JSON.parse(await readFile(join(app.dir, "codex-plan-settings.json"), "utf8")), { fast: false });
});

test("sessions share one snapshot instead of each querying the backend", async (t) => {
	const app = await setup(t);
	const [first, second] = [app.session(), app.session()];
	await Promise.all([first.start(), second.start()]);
	// The second session finds the lock held and polls for the first one's snapshot.
	await new Promise(resolve => setTimeout(resolve, 400));
	assert.equal(app.refreshes(), 1);
	assert.match(first.widget()![0], /38%/);
	assert.match(second.widget()![0], /38%/);
	assert.deepEqual((await readdir(app.dir)).sort(), ["auth.json", "codex-plan-aihot.json", "codex-plan-usage.json"]);
	assert.doesNotMatch(await readFile(join(app.dir, "codex-plan-usage.json"), "utf8"), /test-token|acct/);

	// Turns are throttled across sessions, not per session.
	app.use(40);
	app.advance(59_999);
	await second.turn();
	assert.equal(app.refreshes(), 1);
	app.advance(1);
	await second.turn();
	await first.turn();
	assert.equal(app.refreshes(), 2);
	assert.match(first.widget()![0], /40%/);

	// A poll reuses a snapshot that is less than a full period old.
	app.use(42);
	app.advance(240_000);
	await first.tick();
	assert.equal(app.refreshes(), 2);
	app.advance(60_000);
	await first.tick();
	assert.equal(app.refreshes(), 3);
	assert.match(first.widget()![0], /42%/);
});

test("/codex always queries the backend, and a crashed session's lock is taken over", async (t) => {
	const app = await setup(t);
	await writeFile(join(app.dir, "codex-plan-usage.lock"), String(app.now() - 30_000));
	const first = app.session();
	await first.start();
	assert.equal(app.refreshes(), 1);
	app.use(50);
	await first.command();
	assert.equal(app.refreshes(), 2);
	assert.match(first.widget()![0], /50%/);
	assert.match(first.notifications.at(-1)!, /limits refreshed/);
	const second = app.session();
	await second.start();
	assert.equal(app.refreshes(), 2);
	assert.match(second.widget()![0], /50%/);
});

test("logging out hides the line and reports it", async (t) => {
	const app = await setup(t);
	const first = app.session();
	await first.start();
	await writeFile(join(app.dir, "auth.json"), "{}");
	await first.command();
	assert.equal(first.widget(), undefined);
	assert.match(first.notifications.at(-1)!, /not logged in/);
	assert.equal(app.refreshes(), 1);
});

test("only real 401/403 responses show login expired", async (t) => {
	const app = await setup(t);
	app.respond(() => new Response("upstream rejected (401)", { status: 500 }));
	const s = app.session();
	await s.start();
	assert.match(s.widget()![0], /Codex │ unavailable$/);
	assert.doesNotMatch(s.widget()![0], /login expired/);
});

test("a 401 response shows login expired", async (t) => {
	const app = await setup(t);
	app.respond(() => new Response("no", { status: 401 }));
	const s = app.session();
	await s.start();
	assert.equal(s.widget()![0], "Codex │ login expired — /login");
});

test("near-expiry OAuth tokens are refreshed through pi before querying", async (t) => {
	const app = await setup(t);
	const fresh = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fresh-acct" } })).toString("base64url")}.s`;
	const seen: Array<{ authorization?: string; account?: string }> = [];
	app.respond((url, init) => {
		if (!url.startsWith("https://chatgpt.com/")) return new Response("", { status: 304 });
		const headers = init?.headers as Record<string, string>;
		seen.push({ authorization: headers?.Authorization, account: headers?.["ChatGPT-Account-Id"] });
		return new Response(JSON.stringify(url.endsWith("/wham/usage")
			? { plan_type: "pro", rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18_000, reset_after_seconds: 3600 } } }
			: { credits: [] }));
	});
	app.setProviderAuth(async () => ({ auth: { apiKey: fresh }, source: "OAuth" }));
	const s = app.session();
	await s.start();
	assert.match(s.widget()![0], /42%/);
	assert.ok(seen.length > 0);
	assert.ok(seen.every((headers) => headers.authorization === `Bearer ${fresh}`));
	assert.ok(seen.every((headers) => headers.account === "fresh-acct"));
});

test("a failed credential refresh falls back to the stored token", async (t) => {
	const app = await setup(t);
	app.setProviderAuth(async () => { throw new Error("refresh unavailable"); });
	const s = app.session();
	await s.start();
	assert.match(s.widget()![0], /38%/);
});

test("the AIHOT reset calendar is shared across sessions and polled every 10 minutes", async (t) => {
	const app = await setup(t);
	const from = new Date(2026, 11, 20, 2).getTime();
	const through = new Date(2026, 11, 20, 8).getTime();
	const event = (status: string, type: string, a: number, b: number) => ({ status, type, estimate: { from: new Date(a).toISOString(), through: new Date(b).toISOString() } });
	app.calendar({ schemaVersion: 1, events: [
		event("confirmed", "direct_reset", from, through),
		event("announced", "direct_reset", app.now() - 3_600_000, app.now() - 600_000), // window already passed
		event("announced", "direct_reset", from, through),
	] });
	const [first, second] = [app.session(), app.session()];
	await Promise.all([first.start(), second.start()]);
	await new Promise(resolve => setTimeout(resolve, 400));
	// One shared snapshot for every open session: two sessions cost one calendar request.
	assert.equal(app.aihotHeaders().length, 1);
	const expected = `reset ${formatResetWindow(from, through)}`;
	const plain = (line: string) => line.replace(/\x1b\[[0-9;]+m/g, "");
	assert.match(first.widget()![0], /\x1b\[38;2;/); // painted with the fast-mode gradient
	assert.ok(plain(first.widget()![0]).endsWith(`38% │ ${expected}`), first.widget()![0]);
	assert.ok(plain(second.widget()![0]).endsWith(expected), second.widget()![0]);
	// The announcement animates like the fast-mode title even though fast mode is off.
	assert.ok(app.animations() > 0);
	const frames = app.renders();
	app.tickAnimation();
	assert.equal(app.renders(), frames + 1);

	// Five minutes later only the quota is refreshed; the calendar keeps its 10-minute cadence.
	app.advance(300_000);
	await first.tick();
	assert.equal(app.refreshes(), 2);
	assert.equal(app.aihotHeaders().length, 1);

	// At ten minutes it polls again, with the stored ETag.
	app.advance(300_000);
	await first.turn();
	assert.equal(app.aihotHeaders().length, 2);
	assert.equal(app.aihotHeaders()[1]["If-None-Match"], '"calendar-1"');
	assert.ok(plain(first.widget()![0]).endsWith(expected), first.widget()![0]);
});

test("re-login clears a cached login-expired error immediately", async (t) => {
	const app = await setup(t);
	let failing = true;
	app.respond((url) => failing
		? new Response("unauthorized", { status: 401 })
		: new Response(JSON.stringify(url.endsWith("/wham/usage")
			? { plan_type: "pro", rate_limit: { primary_window: { used_percent: 38, limit_window_seconds: 18_000, reset_after_seconds: 3600 } } }
			: { credits: [] })));
	const s = app.session();
	await s.start();
	assert.match(s.widget()![0], /login expired/);
	assert.equal(app.refreshes(), 1);
	failing = false;
	await writeFile(join(app.dir, "auth.json"), JSON.stringify({ "openai-codex": { access: "fresh-token", accountId: "acct" } }));
	await s.turn();
	assert.equal(app.refreshes(), 2);
	assert.match(s.widget()![0], /38%/);
	assert.doesNotMatch(s.widget()![0], /login expired/);
});
