import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { codexDir, writePrivate } from "./shared.ts";

export const speeds = ["Standard", "Fast", "Ultrafast"] as const;
export type Speed = typeof speeds[number];

// https://developers.openai.com/api/docs/pricing — Fast and Ultrafast tables.
// These are model capabilities, not a guarantee of account or workspace access.
const ultrafast = new Set(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol"]);
const fast = new Set([
	...ultrafast, "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna", "gpt-6-sol",
	"gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini",
	"gpt-5.2", "gpt-5.1", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini",
]);

export function serviceTier(speed: Speed, model: ExtensionContext["model"], id = model?.id) {
	if (speed === "Standard" || !model || !id) return;
	if (!(model.provider === "openai" && model.api === "openai-responses") &&
		!(model.provider === "openai-codex" && model.api === "openai-codex-responses")) return;
	const base = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
	if (speed === "Ultrafast") return ultrafast.has(base) ? "ultrafast" : undefined;
	return fast.has(base) ? "priority" : undefined;
}

async function readSpeed(file: string): Promise<Speed> {
	try {
		const settings = JSON.parse(await readFile(file, "utf8"));
		if (settings?.speed === undefined && settings?.fast === true) return "Fast";
		return speeds.find(speed => speed === settings?.speed) ?? "Standard";
	} catch {
		return "Standard";
	}
}

export function speedSettings() {
	const dir = codexDir();
	const file = join(dir, "settings.json");
	let onChange: ((speed: Speed) => void) | undefined;
	let pending: Promise<void> | undefined;
	let dirty = false;

	// Startup, local writes and file events can overlap. Publish only the latest read.
	function reload() {
		dirty = true;
		return pending ??= (async () => {
			try {
				while (dirty) {
					dirty = false;
					const speed = await readSpeed(file);
					if (!dirty) onChange?.(speed);
				}
			} finally {
				pending = undefined;
			}
		})();
	}

	return {
		async start(apply: (speed: Speed) => void) {
			onChange = apply;
			await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
		},
		reload,
		async save(speed: Speed) {
			await writePrivate(file, JSON.stringify({ speed }) + "\n");
			await reload();
		},
		close() {
			onChange = undefined;
		},
	};
}
