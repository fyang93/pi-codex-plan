import assert from "node:assert/strict";
import { test } from "node:test";
import { gradientText } from "../src/gradient.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]+m/g, "");
// Truecolor escape codes before each character: \x1b[38;2;r;g;bm
const colorsOf = (text: string) => [...text.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].map((m) => m.slice(1).join(","));

test("gradientText paints any text with the moving four-color bands", () => {
	const text = "reset 12-20 02:00–08:00";
	const still = gradientText(text);
	const later = gradientText(text, 400);
	assert.equal(strip(still), text);
	assert.equal(strip(later), text);
	assert.match(still, /\x1b\[39m$/);
	assert.notEqual(still, later, "colors move with elapsed time");
	assert.equal(gradientText(text), still);

	const colors = colorsOf(still);
	assert.equal(colors.length, [...text].length);
	// Static sweep starts at the first logo color and ends at the last one.
	assert.equal(colors[0], "77,154,191");
	assert.equal(colors[colors.length - 1], "240,144,130");
	assert.ok(new Set(colors).size > 10, "colors vary across the string");
	// One full cycle later the first color has wrapped to the last logo color.
	assert.equal(colorsOf(later)[0], "240,144,130");

	// The fast-mode title uses the same helper.
	assert.equal(strip(gradientText("Codex")), "Codex");
	assert.notEqual(gradientText("Codex"), gradientText("Codex", 400));
	// A single character still paints without dividing by zero.
	assert.equal(strip(gradientText("x")), "x");
});
