import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

// Use Pi's actual context invalidation and unhandled-rejection policy. Only the network is fake.
test("Pi survives a session switch during quota refresh and handles /codex afterwards", async t => {
	const dir = await mkdtemp(join(tmpdir(), "codex-plan-rpc-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "auth.json"), JSON.stringify({ "openai-codex": { access: "test" } }));
	// Pi installs its own fetch at startup. Keep all requests inside this isolated child.
	await writeFile(join(dir, "offline.mjs"), `
		import { existsSync, writeFileSync } from "node:fs";
		import { setTimeout as sleep } from "node:timers/promises";
		const fakeFetch = async url => {
			if (!String(url).endsWith("/wham/usage")) return Response.json({ credits: [] });
			if (!existsSync("release")) {
				writeFileSync("pending", "");
				while (!existsSync("release")) await sleep(10);
			}
			return Response.json({ plan_type: "pro" });
		};
		Object.defineProperty(globalThis, "fetch", { get: () => fakeFetch, set() {} });
	`);

	const child = spawn("pi", [
		"--offline", "--mode", "rpc", "--no-session", "-ne", "-e", join(import.meta.dirname, "../src/index.ts"),
	], {
		cwd: dir, timeout: 10_000,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, NODE_OPTIONS: "--import=./offline.mjs" },
	});
	const exited = once(child, "close");
	let errors = "";
	child.stderr.setEncoding("utf8").on("data", data => { errors = (errors + data).slice(-2000); });
	try {
		await t.waitFor(() => access(join(dir, "pending")), { timeout: 5000 });
		child.stdin.write('{"type":"new_session"}\n');
		let switched = false;
		let refreshed = false;
		for await (const line of createInterface({ input: child.stdout })) {
			const event = JSON.parse(line);
			if (event.command === "new_session") {
				assert.equal(event.success, true);
				assert.equal(event.data.cancelled, false);
				switched = true;
				await writeFile(join(dir, "release"), "");
				child.stdin.write('{"type":"prompt","message":"/codex"}\n');
			} else if (event.method === "notify" && event.message.includes("limits refreshed")) {
				refreshed = true;
			} else if (event.command === "prompt") {
				assert.equal(event.success, true);
				assert.ok(switched && refreshed);
				return;
			}
		}
		await exited;
		assert.fail("Pi exited before /codex completed: " + errors);
	} finally {
		child.kill();
		await exited;
	}
});
