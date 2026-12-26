/**
 * pi-codex
 *
 * Shows the ChatGPT/Codex quota of the account pi is logged into below the editor
 * (whatever model is selected), lists the banked rate-limit resets, lets you
 * redeem one, and shows the next announced reset from AIHOT's public calendar.
 *
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { browserWarning, connectCredits, creditConnection, creditIdentity, disconnectCredits, refreshCredits } from "./chrome.ts";
import { linkedBenefit, parseGrants, saveCredits, verifiedSpent } from "./credits.ts";
import { apiSegment, formatDuration, type Paint, type QuotaView, renderQuota, type UsageResponse, wantsGradient } from "./quota.ts";
import { CALENDAR_MIN_INTERVAL_MS, type CalendarView, fetchCodexCalendar } from "./aihot.ts";
import { gradientText } from "./gradient.ts";
import { accountKey, agentDir, codexDir, sharedRefresh, watchFiles } from "./shared.ts";
import { serviceTier, speeds, speedSettings, type Speed } from "./speed.ts";

const BACKEND = "https://chatgpt.com/backend-api";
const WIDGET_KEY = "codex";
const REFRESH_MS = 5 * 60_000;
const AFTER_TURN_MIN_MS = 60_000;
// The periodic poll only fetches when no session has refreshed within (almost) a full period.
const TIMER_MIN_AGE_MS = REFRESH_MS - 5_000;
const REQUEST_TIMEOUT_MS = 20_000;
const USER_AGENT = "pi-codex";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

interface CodexAuth {
	access: string;
	accountId?: string;
	expires?: number;
}

const quotaKey = (auth: CodexAuth) => accountKey(`balance-v4\n${auth.accountId ?? ""}\n${auth.access}`);

/** HTTP rejection from the backend, kept structured so callers do not have to parse error text. */
class HttpError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function accessAccountId(access: string): string | undefined {
	try {
		const payload = JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8"));
		const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
		return typeof accountId === "string" && accountId ? accountId : undefined;
	} catch {
		return undefined;
	}
}

interface ResetCredit {
	id: string;
	reset_type: string;
	status: string;
	granted_at: string;
	expires_at?: string | null;
	title?: string | null;
	description?: string | null;
}

interface ResetCreditsResponse {
	credits: ResetCredit[];
	available_count?: number;
}

type ConsumeCode = "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed";

interface ConsumeResponse {
	code: ConsumeCode;
	windows_reset?: number;
}

function authPath(): string {
	return join(agentDir(), "auth.json");
}

async function readAuth(): Promise<CodexAuth> {
	let raw: string;
	try {
		raw = await readFile(authPath(), "utf8");
	} catch {
		throw new Error("No pi credentials found. Log in to ChatGPT in pi first (/login).");
	}
	const auth = JSON.parse(raw)?.["openai-codex"] as CodexAuth | undefined;
	if (!auth?.access) {
		throw new Error("pi is not logged in to a ChatGPT (Codex) account. Run /login and pick ChatGPT.");
	}
	return auth;
}

/**
 * Prefer pi's resolved provider auth so an OAuth token near expiry is refreshed and persisted
 * under pi's credential lock. Fall back to the stored credential when the registry is unavailable
 * or a refresh fails; the backend's 401/403 remains the authoritative rejection.
 */
async function resolveAuth(registry: ExtensionContext["modelRegistry"]): Promise<CodexAuth> {
	const stored = await readAuth();
	try {
		const resolved = await registry?.getProviderAuth("openai-codex");
		const access = resolved?.auth?.apiKey;
		if (access) return { access, accountId: accessAccountId(access) ?? stored.accountId, expires: stored.expires };
	} catch {
		// Use the stored credential; the quota request will decide whether it is still accepted.
	}
	return stored;
}

async function api<T>(auth: CodexAuth, path: string, init?: RequestInit): Promise<T> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${auth.access}`,
		"User-Agent": USER_AGENT,
		...((init?.headers as Record<string, string> | undefined) ?? {}),
	};
	if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;

	const response = await fetch(`${BACKEND}${path}`, {
		...init,
		headers,
		signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	if (!response.ok) {
		if (response.status === 401 || response.status === 403) {
			throw new HttpError(response.status, "ChatGPT session rejected (HTTP " + response.status + "). Re-login in pi with /login.");
		}
		// The backend may echo account details in error bodies.
		await response.body?.cancel().catch(() => {});
		throw new HttpError(response.status, `${init?.method ?? "GET"} ${path} failed: HTTP ${response.status}`);
	}
	return (await response.json()) as T;
}

async function availableResets(auth: CodexAuth, signal?: AbortSignal) {
	const result = await api<ResetCreditsResponse>(auth, "/wham/rate-limit-reset-credits", { signal });
	if (!Array.isArray(result?.credits)) throw new Error("Reset credits unavailable.");
	return result.credits.filter(credit => credit.status === "available");
}

function expiryMs(credit: ResetCredit): number {
	const parsed = credit.expires_at ? Date.parse(credit.expires_at) : Number.NaN;
	// Credits without a usable expiry sort last; they are never the urgent one.
	return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

function formatLocal(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Soonest expiry first. The backend already returns them that way, so only sort when it does not. */
function soonestFirst(credits: ResetCredit[]): ResetCredit[] {
	const alreadySorted = credits.every((credit, i) => i === 0 || expiryMs(credits[i - 1]) <= expiryMs(credit));
	return alreadySorted ? credits : [...credits].sort((a, b) => expiryMs(a) - expiryMs(b));
}

export default function (pi: ExtensionAPI) {
	const browseEntry = () => pi.getAllTools?.().find(tool => tool.name === "browse")?.sourceInfo?.path;
	// Each replacement gets a fresh extension instance; pending requests can outlive this one.
	let closed = false;
	const settings = speedSettings();
	let speed: Speed = "Standard";
	pi.on("before_provider_request", ({ payload }, { model }) => {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const id = "model" in payload && typeof payload.model === "string" ? payload.model : model?.id;
		const tier = serviceTier(speed, model, id);
		if (tier) return { ...payload, service_tier: tier };
	});

	let view: QuotaView = {};
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let hasLogin = false;
	let refreshing: Promise<void> | undefined;
	let manualRefresh = false;
	// The registry can renew a token before the on-disk credential changes.
	let source: { login: string; key: string; revision?: string } | undefined;
	let generation = 0;
	let unwatch: (() => void) | undefined;
	let connecting: AbortController | undefined;
	// Shared by every pi session, so many open sessions cost no more requests than one.
	const shared = sharedRefresh<QuotaView>("usage");
	// AIHOT's reset calendar is account-independent and polled at most every 10 minutes.
	const resetCalendar = sharedRefresh<CalendarView>("aihot");

	const paint = (theme: ExtensionContext["ui"]["theme"], start = Date.now()): Paint => ({
		fg: (color, text) => theme.fg(color, text),
		bold: (text) => theme.bold(text),
		gradient: (text) => gradientText(text, Date.now() - start),
	});

	/** The plan line below the editor; hidden while pi is not logged in to ChatGPT. */
	const render = (ctx: ExtensionContext, show: boolean) => {
		if (closed) return;
		if (!show) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			const start = Date.now();
			const style = paint(ctx.ui.theme, start);
			const accelerated = serviceTier(speed, ctx.model);
			if (accelerated) style.gradientTitle = accelerated === "ultrafast" ? "Codex✦" : "Codex";
			// Any gradient on the line (fast title, announced reset, or a reset expiring within a day) ticks the bands.
			const redraw = () => {
				try {
					if (!closed && !disposed) tui.requestRender();
				} catch {
					dispose();
				}
			};
			const timer = accelerated || wantsGradient(view, start) ? setInterval(redraw, 50) : undefined;
			timer?.unref?.();
			// Keep idle countdowns current without fetching usage or duplicating the animation loop.
			let tick: ReturnType<typeof setTimeout> | undefined;
			// Never display a manual snapshot as an automatic reading.
			const visible = view.apiCredits?.verified && !view.apiCredits.stale ? view : { ...view, apiCredits: undefined };
			const credits = visible.apiCredits;
			const deadline = credits?.snapshot && !verifiedSpent(credits)
				? Math.min(credits.expiresAt, credits.snapshot.checkedAt + 6 * 60_000) : credits?.expiresAt;
			let disposed = false;
			const dispose = () => {
				disposed = true;
				clearInterval(timer);
				clearTimeout(tick);
			};
			const schedule = () => {
				if (closed || disposed || timer || !deadline) return;
				const remaining = deadline - Date.now();
				if (remaining <= 0) return;
				tick = setTimeout(() => {
					redraw();
					schedule();
				}, Math.min(remaining, remaining % 60_000 + 1));
				tick.unref?.();
			};
			schedule();
			return {
				render: (width: number) => {
					if (closed || disposed) return [];
					try {
						return renderQuota(deadline && deadline <= Date.now()
							? { ...visible, apiCredits: undefined } : visible, width, style);
					} catch {
						dispose();
						return [];
					}
				},
				invalidate: () => {},
				dispose,
			};
		}, { placement: "belowEditor" });
	};

	const fetchView = async (
		auth: CodexAuth,
		checkBalance: boolean,
		previous: QuotaView = {},
		recheckAuth: () => Promise<CodexAuth>,
	) => {
		// The first attempt, one credential retry, benefit lookup and Chrome share one budget.
		const deadline = AbortSignal.timeout(24_000);
		const requests = () => {
			const signal = AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
			return [api<UsageResponse>(auth, "/wham/usage", { signal }), availableResets(auth, signal)] as const;
		};
		let [usage, credits, calendar] = await Promise.allSettled([
			...requests(),
			resetCalendar.refresh("codex-resets", CALENDAR_MIN_INTERVAL_MS, fetchCodexCalendar),
		]);
		const unauthorized = [usage, credits].some(r => r.status === "rejected" && r.reason instanceof HttpError && r.reason.status === 401);
		let renewedFrom: string | undefined;
		if (unauthorized && !deadline.aborted) {
			// Pi's credential refresh does not accept an AbortSignal.
			const latest = await Promise.race([recheckAuth(), once(deadline, "abort").then(() => undefined)])
				.catch(() => undefined);
			if (latest && latest.access !== auth.access) {
				if (auth.accountId && auth.accountId === latest.accountId) renewedFrom = quotaKey(auth);
				auth = latest;
				previous = {};
				[usage, credits] = await Promise.allSettled(requests());
			}
		}
		let apiCredits: QuotaView["apiCredits"];
		if (auth.accountId && usage.status === "fulfilled" && usage.value?.account_id === auth.accountId) {
			const signal = AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
			const benefit = await linkedBenefit(auth.accountId, path => api(auth, path, { redirect: "error", signal }))
				.catch(() => undefined);
			if (benefit) apiCredits = await refreshCredits(auth.accountId, benefit,
				AbortSignal.any([deadline, AbortSignal.timeout(16_000)]), checkBalance ? undefined : previous.apiCredits, browseEntry());
		}
		const available = credits.status === "fulfilled" ? credits.value : undefined;
		return { key: quotaKey(auth), renewedFrom, view: {
			apiCredits,
			usage: usage.status === "fulfilled" ? usage.value : previous.usage,
			resets: available?.length,
			resetExpiresAt: available?.length ? Math.min(...available.map(expiryMs)) : undefined,
			nextReset: calendar.status === "fulfilled" ? calendar.value.view?.next : previous.nextReset,
			error: usage.status === "rejected" ? shortError(usage.reason) : undefined,
		} };
	};

	const hide = (ctx: ExtensionContext) => {
		hasLogin = false;
		source = undefined;
		view = {};
		shared.forget();
		render(ctx, false);
	};

	const withoutDisconnectedBalance = (data: QuotaView, connected: string) => {
		const account = data.usage?.account_id;
		if (data.apiCredits?.verified && (!account || creditIdentity(account, data.apiCredits) !== connected)) {
			return { ...data, apiCredits: undefined };
		}
		return data;
	};

	// Passive readers never resolve OAuth, acquire a lock, write files, or refresh Chrome.
	// A local refresh or a newer event supersedes any in-flight reads.
	const followSnapshot = async (ctx: ExtensionContext) => {
		const ticket = ++generation;
		const [auth, connected] = await Promise.all([readAuth().catch(() => undefined), creditConnection()]);
		if (closed || ticket !== generation) return;
		if (!auth) return hide(ctx);
		const storedKey = quotaKey(auth);
		if (refreshing) {
			// Revocation must not wait for a slow backend. Defer only the new reading.
			if (source && storedKey !== source.login) hide(ctx);
			const visible = withoutDisconnectedBalance(view, connected);
			if (visible !== view) {
				view = visible;
				render(ctx, hasLogin);
			}
			await refreshing.catch(() => {});
			if (!closed && ticket === generation) await followSnapshot(ctx);
			return;
		}
		const key = storedKey === source?.login ? source.key : storedKey;
		const snapshot = await shared.read(key);
		if (closed || ticket !== generation) return;
		const account = snapshot?.view.usage?.account_id;
		if (account && auth.accountId && account !== auth.accountId) return hide(ctx);
		if (!snapshot && source?.login !== storedKey) return hide(ctx);
		const changed = snapshot && (!snapshot.revision || source?.revision !== snapshot.revision);
		const next = withoutDisconnectedBalance(changed ? snapshot.view : view, connected);
		if (next === view) return;
		if (changed) {
			source = { login: storedKey, key, revision: snapshot.revision };
			hasLogin = true;
		}
		view = next;
		render(ctx, hasLogin);
	};

	/**
	 * Show usage and banked resets; follows the login, never the selected model. Only queries the
	 * backend if no pi session has done so within `minAge`; otherwise the shared snapshot is shown.
	 */
	const refresh = async (
		ctx: ExtensionContext,
		trigger: "turn" | "timer" | "manual" | "mutation" | "reset" = "turn",
		getAuth = () => resolveAuth(ctx.modelRegistry),
	) => {
		const minAge = trigger === "timer" ? TIMER_MIN_AGE_MS : trigger === "turn" ? AFTER_TURN_MIN_MS : 0;
		// Mutations must not reuse a refresh that began before the change.
		while (refreshing) {
			if (minAge || (trigger === "manual" && manualRefresh)) return refreshing;
			await refreshing.catch(() => {});
		}
		if (closed) return;
		++generation;
		manualRefresh = trigger === "manual";
		refreshing = (async () => {
			try {
				const stored = await readAuth().catch(() => undefined);
				if (closed) return;
				if (!stored) return hide(ctx);
				const auth = await getAuth().catch(() => undefined);
				if (closed) return;
				if (!auth) return hide(ctx);
				// Include the access token so a login refresh or re-login starts from a clean snapshot
				// instead of reusing a cached "login expired" error for the same account.
				const result = await shared.refresh(quotaKey(auth), minAge,
					previous => fetchView(auth, trigger === "manual" || trigger === "mutation", previous, getAuth),
					trigger === "manual");
				const [current, connected] = await Promise.all([readAuth().catch(() => undefined), creditConnection()]);
				if (closed) return;
				const reported = result.view?.usage?.account_id;
				if (!current || (quotaKey(current) !== quotaKey(stored) && quotaKey(current) !== result.key)
					|| (reported && auth.accountId && reported !== auth.accountId)) return hide(ctx);
				hasLogin = true;
				source = { login: quotaKey(current), key: result.key ?? quotaKey(auth), revision: result.revision };
				// A timed-out lock wait may return a cached view, not a manual reading.
				view = !minAge && !result.fetched && !result.joined ? { error: "unavailable" }
					: withoutDisconnectedBalance(result.view ?? {}, connected);
				render(ctx, true);
			} finally {
				refreshing = undefined;
			}
		})();
		return refreshing;
	};

	// Detached work has no Pi caller to handle a rejection. Retry on the next normal refresh.
	const background = (task: Promise<void> | undefined) => {
		void task?.catch(() => {});
	};

	const stopTimers = () => {
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		await settings.start(next => {
			if (closed || speed === next) return;
			speed = next;
			if (ctx.hasUI && hasLogin) render(ctx, true);
		});
		if (closed) return settings.close();
		unwatch?.();
		const follow = () => background(followSnapshot(ctx));
		const stopFiles = watchFiles(codexDir(), {
			"settings.json": () => background(settings.reload()),
			...(ctx.hasUI ? { "usage.json": follow, "credits-connection": follow } : {}),
		});
		const stopAuth = ctx.hasUI ? watchFiles(agentDir(), { "auth.json": follow }) : undefined;
		unwatch = () => { stopFiles(); stopAuth?.(); };
		await settings.reload();
		if (closed || !ctx.hasUI) return;
		background(refresh(ctx));
		stopTimers();
		refreshTimer = setInterval(() => background(refresh(ctx, "timer")), REFRESH_MS);
		refreshTimer.unref?.();
	});

	pi.on("model_select", ({ model }, ctx) => {
		if (closed || !ctx.hasUI || speed === "Standard") return;
		render(ctx, hasLogin);
		if (!serviceTier(speed, model)) {
			ctx.ui.notify(`${speed} unavailable for ${model.id}. Using Standard; saved speed unchanged.`, "info");
		}
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.hasUI) background(refresh(ctx));
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		closed = true;
		unwatch?.();
		settings.close();
		connecting?.abort();
		stopTimers();
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	});

	pi.registerCommand("codex", {
		description: "Codex plan: refresh limits, import API credits, redeem a reset, or choose a speed",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "credits", label: "credits", description: "Manage API credits" },
				{ value: "fast", label: "fast", description: "Choose Standard, Fast or Ultrafast" },
				{ value: "reset", label: "reset", description: "List banked resets and redeem one" },
			].filter((item) => item.value.startsWith(prefix));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const notify = (...args: Parameters<typeof ctx.ui.notify>) => {
				if (!closed) ctx.ui.notify(...args);
			};
			const command = args.trim().toLowerCase();

			if (command === "fast") {
				if (!ctx.hasUI) {
					notify("Choosing a Codex speed needs an interactive session.", "error");
					return;
				}
				const model = ctx.model;
				const options = speeds.map(s => s === "Standard" || serviceTier(s, model) ? s : `${s} (unavailable)`);
				const active = serviceTier(speed, model) ? speed : "Standard";
				const status = active === speed ? active : `${active} (saved: ${speed})`;
				const choice = await ctx.ui.select(`Codex speed · ${model?.id ?? "no model"} · current: ${status}`, options);
				if (closed || !choice) return;
				const next = speeds.find(s => s === choice);
				if (!next) {
					notify("This speed is unavailable for the selected model. No changes made.", "info");
					return;
				}
				if (next === speed) return;
				if (next !== "Standard") {
					const answer = await ctx.ui.select(
						`Enable ${next} in all open and future sessions? It may cost more and requires plan access. Unsupported models use Standard.`,
						["Cancel", "Confirm"],
					);
					if (closed || answer !== "Confirm") return;
				}
				try {
					await settings.save(next);
				} catch (error) {
					notify(`Could not save Codex speed: ${error instanceof Error ? error.message : String(error)}`, "error");
					return;
				}
				notify(`Codex speed: ${speed}.`, "info");
				return;
			}

			let action: string | undefined;
			if (command === "credits") {
				if (!ctx.hasUI) return;
				const title = view.apiCredits?.snapshot
					? apiSegment(view.apiCredits, Date.now()).plain : "API credits";
				if (connecting) {
					if (await ctx.ui.select(title, ["Keep checking", "Cancel check"]) === "Cancel check") {
						connecting?.abort();
						notify("Cancelled Platform sign-in.", "info");
					}
					return;
				}
				const options = await creditConnection()
					? ["Check balance", "Disconnect Chrome"]
					: ["Connect Chrome", "Import table"];
				if (closed) return;
				action = await ctx.ui.select(title, options);
				if (closed || !action) return;
			} else if (command && command !== "reset") {
				notify("Use /codex credits, /codex fast or /codex reset.", "info");
				return;
			}

			const refreshLimits = async (signal?: AbortSignal, afterChange = false) => {
				await refresh(ctx, afterChange ? "mutation" : "manual");
				if (closed || signal?.aborted) return false;
				if (!hasLogin) {
					notify("pi is not logged in to a ChatGPT (Codex) account. Run /login and pick ChatGPT.", "error");
					return false;
				}
				if (view.error || !view.usage) {
					notify(`Codex limits: ${view.error ?? "unavailable"}.`, "warning");
					return false;
				}
				return true;
			};

			if (action === "Check balance" || action === "Connect Chrome") {
				if (connecting) return;
				const controller = connecting = new AbortController();
				const { signal } = controller;
				const login = action !== "Check balance";
				notify(login ? "Checking your current Chrome sign-in via Pi Browse. A temporary background tab will close after verification." :
					"Checking Platform in the background. You can continue chatting.", "info");
				background((async () => {
					if (!await refreshLimits(signal)) return;
					const account = view.usage?.account_id;
					const benefit = view.apiCredits;
					if (!account || !benefit || benefit.expiresAt <= Date.now()) {
						notify("No verified linked API benefit in this session.", "warning");
						return;
					}
					if (login) {
						await connectCredits(account, benefit, AbortSignal.any([signal, AbortSignal.timeout(16_000)]), browseEntry());
						signal.throwIfAborted();
						if (!await refreshLimits(signal, true)) return;
					}
					const current = view.apiCredits;
					if (current?.verified && current.snapshot) {
						notify(apiSegment(current, Date.now()).plain, "info");
					} else notify("Could not verify Platform. Check your sign-in and organization.", "warning");
				})().catch(error => {
					if (!signal.aborted) notify(browserWarning(error), "warning");
				}).finally(() => { if (connecting === controller) connecting = undefined; }));
				return;
			}

			if (action === "Disconnect Chrome") {
				connecting?.abort();
				try {
					await disconnectCredits();
					await refresh(ctx, "mutation");
					notify("Platform balance disconnected.", "info");
				} catch (error) {
					notify(error instanceof Error ? error.message : "Disconnect failed.", "warning");
				}
				return;
			}

			if (command !== "reset") {
				const chrome = !command && await creditConnection();
				const report = () => {
					const balance = view.apiCredits && (view.apiCredits.verified || action === "Import table")
						? " " + apiSegment(view.apiCredits, Date.now()).plain : chrome ? " API balance unavailable." : "";
					if (view.resets === undefined) {
						notify(`Banked reset count unavailable.${balance}`, "warning");
					} else {
						notify(`Codex${view.usage?.plan_type ? " " + view.usage.plan_type : ""} limits refreshed; ${view.resets} banked reset(s).${balance}`, "info");
					}
				};
				if (chrome) {
					background(refreshLimits().then(ok => { if (ok) report(); })
						.catch(() => notify("Could not refresh Codex limits.", "warning")));
					return;
				}
				if (!await refreshLimits()) return;
				if (action === "Import table") {
					const account = view.usage?.account_id;
					const benefit = view.apiCredits;
					if (!ctx.hasUI || !account || !benefit || benefit.expiresAt <= Date.now()) {
						notify("No verified linked API benefit in this session.", "warning");
						return;
					}
					const url = "https://platform.openai.com/settings/organization/billing/credit-grants?with_org=" + benefit.org;
					notify(url, "info");
					const input = await ctx.ui.editor("Paste Credit Grants table including header (not an API key)");
					if (closed || !input?.trim()) return;
					const grants = parseGrants(input, benefit, Date.now());
					if (!grants) {
						notify("Could not verify the USD table. Copy from Received through the last row.", "warning");
						return;
					}
					try {
						await saveCredits(account, benefit, grants);
					} catch {
						notify("Could not save the API credit snapshot.", "error");
						return;
					}
					if (!await refreshLimits(undefined, true)) return;
				}
				report();
				return;
			}

			if (!ctx.hasUI) {
				notify("/codex reset needs an interactive session.", "error");
				return;
			}

			let auth: CodexAuth;
			let available: ResetCredit[];
			try {
				auth = await resolveAuth(ctx.modelRegistry);
				if (closed) return;
				available = soonestFirst(await availableResets(auth));
			} catch (error) {
				notify(error instanceof HttpError ? error.message : "Could not load reset credits. Check your Codex login.", "error");
				return;
			}

			if (closed) return;
			if (available.length === 0) {
				notify("No reset credits available on this ChatGPT account.", "info");
				return;
			}

			const now = Date.now();
			const options = available.map((credit, index) => {
				const title = credit.title?.trim() || "Rate limit reset";
				const expires = expiryMs(credit);
				const when = Number.isFinite(expires)
					? `expires ${formatLocal(expires)} (in ${formatDuration(expires - now)})`
					: "no expiry";
				return `${index + 1}. ${title} — ${when}`;
			});

			const picked = await ctx.ui.select(
				`${available.length} reset${available.length === 1 ? "" : "s"} available — soonest to expire first`,
				options,
			);
			if (closed || !picked) return;

			const chosen = available[options.indexOf(picked)];
			if (!chosen) return;

			const account = auth.accountId || accessAccountId(auth.access);
			const label = accountKey(account || auth.access).slice(0, 8);
			// Cancel is listed first so it is the highlighted default.
			const answer = await ctx.ui.select(
				`Account #${label}: Redeem "${chosen.title?.trim() || "this reset"}"? This uses it up.`,
				["Cancel", "Confirm"],
			);
			if (closed) return;
			if (answer !== "Confirm") {
				notify("Cancelled. No reset was used.", "info");
				return;
			}

			// Token renewal is safe only with a stable account ID. Check the file too:
			// the provider registry can still hold the previous login.
			const matches = (other: CodexAuth) => {
				const claim = accessAccountId(other.access);
				if (claim && other.accountId && claim !== other.accountId) return false;
				return (other.accountId || claim) === account && (!!account || other.access === auth.access);
			};
			const stillLoggedIn = () => readAuth().then(matches, () => false);
			const current = await resolveAuth(ctx.modelRegistry).catch(() => undefined);
			if (!current || !matches(current) || !await stillLoggedIn()) {
				notify("Account changed or unavailable. Cancelled without using a reset. Run /codex reset to select again.", "warning");
				return;
			}
			if (closed) return;

			let result: ConsumeResponse | undefined;
			try {
				result = await api<ConsumeResponse>(current, "/wham/rate-limit-reset-credits/consume", {
					method: "POST",
					redirect: "error",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ redeem_request_id: randomUUID(), credit_id: chosen.id }),
				});
			} catch (error) {
				if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
					notify(error.message, "error");
					return;
				}
				// The server may already have spent the card. Never retry the POST.
			}

			switch (result?.code) {
				case "nothing_to_reset":
					notify("Nothing to reset — your quota is not limited right now.", "warning");
					return;
				case "no_credit":
					notify("That reset is no longer available.", "warning");
					return;
				case "already_redeemed":
					notify("That reset was already used.", "warning");
					return;
				case "reset":
					break;
				default:
					notify("Reset outcome unknown. The card may have been used. Check limits and remaining resets before redeeming another.", "warning");
			}

			// Track the actual reading, including a possible credential retry on GET.
			let sameAccount = false;
			await refresh(ctx, "reset", async () => {
				const latest = await resolveAuth(ctx.modelRegistry);
				sameAccount = matches(latest);
				return latest;
			});
			const reported = view.usage?.account_id;
			if (!hasLogin || !sameAccount || (reported && reported !== account) || !await stillLoggedIn()) {
				notify(`Account changed or unavailable. Could not verify the original account #${label}. The reset may have been used. Run /codex there before redeeming another.`, "warning");
				return;
			}
			if (result?.code === "reset") notify("Reset applied.", "info");
			if (view.error || !view.usage || view.resets === undefined) {
				notify("Could not verify limits and remaining resets. Run /codex before redeeming another.", "warning");
			}
		},
	});
}

function shortError(reason: unknown): string {
	return reason instanceof HttpError && reason.status === 401
		? "login expired — /login"
		: "unavailable";
}
