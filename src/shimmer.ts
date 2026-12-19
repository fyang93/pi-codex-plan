// Match the moving logo-color bands of the Radius entry in pi's /login selector.
const colors = [[77, 154, 191], [131, 204, 210], [241, 190, 87], [240, 144, 130]];

export function codexShimmer(elapsedMs: number): string {
	return Array.from("Codex", (char, i) => `\x1b[38;2;${gradientRgb(i - elapsedMs / 100).join(";")}m${char}`).join("") + "\x1b[39m";
}

/** Color of one band position; a full cycle of the four logo colors spans 16 steps. */
function gradientRgb(position: number): number[] {
	const phase = (((position % 16) + 16) % 16) / 4;
	const band = Math.floor(phase);
	const t = phase - band;
	const blend = t * t * (3 - 2 * t);
	return colors[band].map((v, c) => Math.round(v + (colors[(band + 1) % 4][c] - v) * blend));
}

/** The same four logo colors swept once across a whole string, for static text. */
export function codexGradient(text: string): string {
	const chars = Array.from(text);
	const span = Math.max(1, chars.length - 1);
	// 12 steps run from the first logo color to the last one, so both ends look deliberate.
	return chars.map((char, i) => `\x1b[38;2;${gradientRgb((i / span) * 12).join(";")}m${char}`).join("") + "\x1b[39m";
}
