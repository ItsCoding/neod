import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { NOTES_FAILING_AFTER_MS, notesBackupAttention } from "./attention.js";
import { createBackupWriter } from "./backup.js";

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-attention-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const PAGE = {
	id: "page00000001",
	parentId: null,
	kind: "page" as const,
	title: "Trip",
	trashedAt: null,
	updatedAt: 1,
};

function make() {
	const state = { away: true, now: 1_000_000, content: [] as unknown[] };
	const writer = createBackupWriter({
		tree: { nodes: () => [PAGE], get: (id) => (id === PAGE.id ? PAGE : null) },
		content: { slateJson: async () => state.content },
		files: { lookup: () => null },
		root: async () =>
			state.away
				? { kind: "down", warning: "The NAS share nas1 is not mounted." }
				: { kind: "local", root: dir },
		clock: () => state.now,
		timers: { set: () => 0, clear: () => {} },
	});
	const run = async () => {
		writer.schedule(PAGE.id);
		await writer.flushAll();
		return notesBackupAttention(writer, state.now);
	};
	return { state, writer, run };
}

describe("a failing Notes backup on Home", () => {
	test("shows only once it has lasted, and goes with the first run that works", async () => {
		const { state, run } = make();
		expect(await run()).toEqual([]);
		state.now += NOTES_FAILING_AFTER_MS - 1;
		expect(await run()).toEqual([]);
		state.now += 1;
		expect(await run()).toEqual([
			{
				id: "notes-backup-failed",
				level: "error",
				title: "The backup of Notes is failing",
				detail:
					"The NAS share nas1 is not mounted. The pages are safe in neod; their backup copies are behind.",
				href: "/notes",
			},
		]);
		state.away = false;
		expect(await run()).toEqual([]);
		// a new failure counts from its own start
		state.away = true;
		expect(await run()).toEqual([]);
	});

	test("a page that cannot be a backup at all counts too", async () => {
		const { state, writer, run } = make();
		state.away = false;
		let deep: unknown = { text: "x" };
		for (let i = 0; i < 300; i++) deep = { type: "p", children: [deep] };
		state.content = [deep];
		expect(await run()).toEqual([]);
		state.now += NOTES_FAILING_AFTER_MS;
		expect(notesBackupAttention(writer, state.now)).toHaveLength(1);
		state.content = [];
		expect(await run()).toEqual([]);
	});
});
