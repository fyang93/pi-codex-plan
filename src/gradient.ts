/**
 * Fast-mode color bands: the moving logo palette of the Radius entry in pi's /login selector.
 * `gradientText` is the one helper every animated piece calls; `elapsedMs` drives the motion.
 */

const colors = [[77, 154, 191], [131, 204, 210], [241, 190, 87], [240, 144, 130]];

/** Color of one band position; a full cycle of the four logo colors spans 16 steps. */
function gradientRgb(position: number): number[] {
	const phase = (((position % 16) + 16) % 16) / 4;
	const band = Math.floor(phase);
	const t = phase - band;
	const blend = t * t * (3 - 2 * t);
	return colors[band].map((v, c) => Math.round(v + (colors[(band + 1) % 4][c] - v) * blend));
}

/** Paints `text` in the moving four-color gradient; static when `elapsedMs` is 0. */
export function gradientText(text: string, elapsedMs = 0): string {
	const chars = Array.from(text);
	const span = Math.max(1, chars.length - 1);
	// 12 steps run from the first logo color to the last one, so both ends look deliberate.
	return chars.map((char, i) => `\x1b[38;2;${gradientRgb((i / span) * 12 - elapsedMs / 100).join(";")}m${char}`).join("") + "\x1b[39m";
}
