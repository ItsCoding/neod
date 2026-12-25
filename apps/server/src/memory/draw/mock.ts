import type { MemoryDrawSettings } from "@neo/shared";
import type { DrawModel } from "./model.js";
import type { DrawnFact } from "./types.js";

// The mock host's stand-in for the model: it sends nothing anywhere. Each message a person typed becomes one decision that
// quotes it, so that the app has facts to show.

export const createMockDrawModel = (
	settings: () => MemoryDrawSettings,
): DrawModel => ({
	ready: () => (settings().on ? "ready" : "off"),
	keyed: () => true,
	affords: () => true,
	// the answer about a week: a part for each of the first entries, citing it
	async write({ prompt }) {
		if (!settings().on) return { ok: false, code: "off" };
		const entries = [...prompt.matchAll(/^\{"n":(\d+),.*"text":(".*")\}$/gm)];
		return {
			ok: true,
			output: {
				parts: entries.slice(0, 3).map(([, n, text]) => ({
					text: `You worked on ${JSON.parse(text as string)}`,
					sources: [Number(n)],
				})),
				open: [],
			},
		};
	},
	async draw(call) {
		if (!settings().on) return { ok: false, code: "off" };
		const facts: DrawnFact[] = call.rows
			.filter((row) => row.who === "owner")
			.map((row) => ({
				kind: "decision",
				text: row.text,
				quote: [...row.text].slice(0, 200).join(""),
				row: row.number,
				replaces: null,
			}));
		return { ok: true, facts };
	},
});
