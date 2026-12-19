import assert from "node:assert/strict";
import { test } from "node:test";
import { codexGradient, codexShimmer } from "../src/shimmer.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]+m/g, "");
// Truecolor escape codes before each character: \x1b[38;2;r;g;bm
const colorsOf = (text: string) => [...text.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map((m) => m.slice(1).join(","));

test("the shimmer still animates the four logo colors over the title", () => {
	const still = codexShimmer(0);
	const later = codexShimmer(400);
	assert.equal(strip(still), "Codex");
	assert.equal(strip(later), "Codex");
	assert.notEqual(still, later);
	assert.match(still, /\x1b\[39m$/);
});

test("the gradient sweeps all four logo colors once across the text without animating", () => {
	const text = "reset 12-20 02:00–08:00";
	const painted = codexGradient(text);
	assert.equal(strip(painted), text);
	assert.match(painted, /\x1b\[39m$/);
	assert.equal(codexGradient(text), painted);
	const colors = colorsOf(painted);
	assert.equal(colors.length, [...text].length);
	// Start is the first logo color, end is the last one after one sweep.
	assert.equal(colors[0], "77,154,191");
	assert.equal(colors[colors.length - 1], "240,144,130");
	assert.ok(new Set(colors).size > 10, "colors vary across the string");
	// A single character still paints without dividing by zero.
	assert.equal(strip(codexGradient("x")), "x");
});
