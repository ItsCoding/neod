// A question of neod memory to the person at the terminal.

import type { Api } from "./state.js";

const HEADER = "neod memory";
/** An answer that comes faster than anyone reads the question was a key meant for the prompt. */
const READING_MS = 1_000;

/** The number of the picked option, "esc", or null for no answer. */
export async function choose(
	$: Api,
	text: string,
	options: string[],
): Promise<number | "esc" | null> {
	const shown = await $.clock.now();
	let picked: string;
	try {
		picked = await $.ui.ask(text, { header: HEADER, options });
	} catch (error) {
		return String(error).includes("no answer") ? "esc" : null;
	}
	if ((await $.clock.now()) - shown < READING_MS) return null;
	const index = options.indexOf(picked);
	if (index >= 0) return index;
	// typed into the dialog instead of the prompt: put it back
	if (picked.trim() !== "")
		await $.prompt.fill({ text: picked, mode: "insert" });
	return null;
}
