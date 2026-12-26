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
	async write({ prompt }, still) {
		if (!settings().on) return { ok: false, code: "off" };
		if (!still()) return { ok: false, code: "held" };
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
	async draw(call, still) {
		if (!settings().on) return { ok: false, code: "off" };
		if (!still()) return { ok: false, code: "held" };
		const typedRows = call.rows.filter((row) => row.who === "owner");
		// imported notes hold no typed message: one guess of the first, so that a run shows something
		const from =
			typedRows.length === 0 &&
			!call.notes &&
			call.rows.every((row) => row.who === "agent")
				? call.rows.slice(0, 1)
				: typedRows;
		const facts: DrawnFact[] = from.map((row) => ({
			kind: "decision",
			text: row.text,
			quote: [...row.text].slice(0, 200).join(""),
			row: row.number,
			replaces: null,
		}));
		if (!call.notes) return { ok: true, facts };
		const typed = call.rows.filter((row) => row.who === "owner");
		const [first] = typed;
		const cut = (text: string) => [...text].slice(0, 120).join("");
		return {
			ok: true,
			facts,
			notes: typed.map((row) => ({
				kind: "decision",
				title: cut(row.text),
				text: cut(row.text),
				files: [],
				first_row: row.number,
				last_row: row.number,
			})),
			summary: first
				? { asked: cut(first.text), done: "", learned: "", next: "" }
				: call.notes.summary,
		};
	},
});
