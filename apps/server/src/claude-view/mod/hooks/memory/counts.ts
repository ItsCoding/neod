// What the mod reports about a folder answered No, while neod's switch for it is on: token sums per hour and model, and
// nothing that says which folder. No git runs, and no session, path, cost or limit is noted. neod says in its hello whether
// it counts; where it does not, nothing is kept.

import type { CountRow } from "./memory.js";
import { type Api, loadProjects, randomId } from "./state.js";

const ON = "counts.on";
/** The owner of this computer has read that it counts. */
const SAID = "counts.said";
const OPEN = "counts.open";
const SEND = "counts.send.";
const HOUR = 3_600_000;
/** neod takes no more rows in one delivery. */
const ROWS_MAX = 200;
const OPEN_MAX = 2_000;
const MODEL = /^(other|claude-[a-z0-9-]+(\[1m\])?)$/;

export const SAYS =
	"neod counts its tokens per hour and model, without saying where.";
export const SWITCH = "Switch it off in neod: Memory, Storage and settings.";

const count = (value: unknown): number =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
const rowsOf = (value: unknown): CountRow[] =>
	Array.isArray(value) ? (value as CountRow[]) : [];

export async function counting($: Api): Promise<boolean> {
	return (await $.store.get(ON)) === true;
}

/** neod's word on its switch. Off: what waits is dropped. */
export async function heardCounts($: Api, on: boolean): Promise<void> {
	if (on) {
		if (!(await counting($))) await $.store.set(ON, true);
		return;
	}
	for (const key of await $.store.keys())
		if (key.startsWith("counts.")) await $.store.delete(key);
}

export async function saidCounts($: Api): Promise<void> {
	await $.store.set(SAID, true);
}

/** One model request of the open folder, where it is answered No. */
export async function counted(
	$: Api,
	open: string | undefined,
	interactive: boolean,
	result: unknown,
): Promise<void> {
	const usage = ((result as { usage?: unknown } | null)?.usage ?? {}) as Record<
		string,
		unknown
	>;
	const { model } = usage;
	if (typeof model !== "string" || !open || !(await counting($))) return;
	if ((await loadProjects($))[open]?.answer !== "no") return;
	if ((await $.store.get(SAID)) !== true) {
		// said before the first count; where nobody would read it, nothing is counted
		if (!interactive) return;
		$.ui.log(
			`neod memory: no conversation from this project is sent. ${SAYS} ${SWITCH}`,
		);
		await saidCounts($);
	}
	const row: CountRow = {
		hour: Math.floor((await $.clock.now()) / HOUR) * HOUR,
		model: model.length <= 80 && MODEL.test(model) ? model : "other",
		input: count(usage.input_tokens),
		output: count(usage.output_tokens),
		cacheRead: count(usage.cache_read_input_tokens),
		cacheWrite: count(usage.cache_creation_input_tokens),
	};
	for (let attempt = 0; attempt < 10; attempt++) {
		const held = await $.store.get(OPEN, { isVersioned: true });
		const rows = rowsOf(held.value);
		const same = rows.find((r) => r.hour === row.hour && r.model === row.model);
		if (same) {
			same.input += row.input;
			same.output += row.output;
			same.cacheRead += row.cacheRead;
			same.cacheWrite += row.cacheWrite;
		} else rows.push(row);
		const { isSet } = await $.store.set(OPEN, rows.slice(-OPEN_MAX), {
			ifVersion: held.version,
		});
		if (isSet) return;
	}
}

/** Moves what was counted into deliveries of their own, each with an id it keeps until neod has answered. */
export async function batchCounts($: Api): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const held = await $.store.get(OPEN, { isVersioned: true });
		const rows = rowsOf(held.value);
		if (rows.length === 0) return;
		// emptied first: what is lost in between is counted too little, never twice
		const { isSet } = await $.store.set(OPEN, [], { ifVersion: held.version });
		if (!isSet) continue;
		for (let from = 0; from < rows.length; from += ROWS_MAX)
			await $.store.set(
				`${SEND}${randomId()}`,
				rows.slice(from, from + ROWS_MAX),
			);
		return;
	}
}

export async function countBatches(
	$: Api,
): Promise<{ key: string; batch: string; hours: CountRow[] }[]> {
	const found: { key: string; batch: string; hours: CountRow[] }[] = [];
	for (const key of await $.store.keys())
		if (key.startsWith(SEND))
			found.push({
				key,
				batch: key.slice(SEND.length),
				hours: rowsOf(await $.store.get(key)),
			});
	return found;
}
