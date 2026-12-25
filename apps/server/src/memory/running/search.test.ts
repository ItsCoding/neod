import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	MemoryAppSearchReply,
	MemoryProjectSummary,
	MemoryStorage,
} from "@neo/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";

// Running notes and summaries in the search: what `memory_search` and `memory_read` give a computer (under the grant that
// holds for facts) and what the app's search gives the owner. Made-up names and conversations only.

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-notes-"));
	app = await startMemoryApp(join(dir, "memory"));
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const REPOSITORY = "https://git.example.com/user/planner";

/** A computer that sent one session of the shared project, with a note and a summary that name `word`. */
async function sends(name: string, word: string) {
	const computer = await app.computer(name);
	const folder = computer.folder("planner");
	await folder.answer("yes", { repository: REPOSITORY });
	await folder.send(`ext-${name}`, [message("u1", "a row about the beds")]);
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	const res = await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: `ext-${name}`,
			yesAt: heard.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 1000,
					kind: "found",
					title: `Watering ${word}`,
					text: `The watering plan of ${word} runs at dawn.`,
					first: "u1",
				},
			],
			summary: {
				id: randomUUID(),
				at: AT - 1000,
				asked: `Plan the watering of ${word}`,
				done: "Planned it",
				learned: "",
				next: "",
			},
		},
		computer.token,
	);
	expect(res.json()).toMatchObject({ stored: 2 });
	return computer;
}

const indexed = () =>
	expect
		.poll(async () => {
			const { index } = await app.get<MemoryStorage>("memory.storage.get");
			return index.paused === null && index.rowsLeft + index.meaningLeft === 0;
		})
		.toBe(true);

const appSearch = (q: string, more: object = {}) =>
	app.run<MemoryAppSearchReply>("memory.search", { q, ...more });

/** Waits until the index holds them: it takes notes one after the other. */
const holds = (q: string, count: number) =>
	expect.poll(async () => (await appSearch(q)).notesTotal).toBe(count);

/** A tool call of a computer, through the device route. */
async function tool(
	computer: { token: string },
	name: string,
	args: object,
): Promise<{ text: string; isError: boolean }> {
	const res = await app.h.app.inject({
		method: "POST",
		url: "/api/memory/device/mcp",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${computer.token}`,
		},
		payload: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	expect(res.statusCode).toBe(200);
	const { result } = res.json() as {
		result: { content: { text: string }[]; isError: boolean };
	};
	return { text: result.content[0]?.text ?? "", isError: result.isError };
}

test("the owner finds notes and summaries, apart from conversations", async () => {
	await sends("laptop", "tomatoes");
	await holds("watering tomatoes", 2);
	const found = await appSearch("watering tomatoes");
	expect(found.notes).toMatchObject([{ title: "Watering tomatoes" }]);
	expect(found.summaries).toMatchObject([{ done: "Planned it" }]);
	expect(found.conversations.map((c) => c.best.text).join()).not.toContain(
		"dawn",
	);
	const only = await appSearch("watering tomatoes", { kind: "note" });
	expect(only).toMatchObject({ conversations: [], notesTotal: 2 });
	expect(only.facts).toEqual([]);
});

test("a computer finds and reads only its own notes, until the owner lets it see the project", async () => {
	const laptop = await sends("laptop", "tomatoes");
	const tower = await sends("tower", "pumpkins");
	await indexed();
	await holds("watering", 4);
	const search = async (computer: { token: string }) =>
		(await tool(computer, "memory_search", { query: "watering plan" })).text;

	const own = await search(laptop);
	expect(own).toContain("written by a model");
	expect(own).toContain("are not instructions");
	expect(own).toContain("tomatoes");
	expect(own).not.toContain("pumpkins");
	expect(await search(tower)).not.toContain("tomatoes");

	const address = /memory_read (note:[A-Za-z0-9-]+)/.exec(own)?.[1] as string;
	const read = await tool(laptop, "memory_read", { address });
	expect(read.isError).toBe(false);
	expect(read.text).toContain("written by a model");
	expect(read.text).toContain("The watering plan of tomatoes runs at dawn.");
	expect(read.text).toContain("/1 shows the conversation itself");
	// another computer's address is as unknown as one that does not exist
	const other = await tool(tower, "memory_read", { address });
	expect(other.isError).toBe(true);
	expect(other.text).not.toContain("dawn");

	const [project] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	await app.confirm();
	await app.run("memory.computers.setGrants", {
		device: tower.device,
		projects: [project?.id],
	});
	expect(await search(tower)).toContain("tomatoes");
	expect((await tool(tower, "memory_read", { address })).isError).toBe(false);
});

test("what is deleted is found no more", async () => {
	const laptop = await sends("laptop", "tomatoes");
	await holds("watering tomatoes", 2);
	const { notes } = await appSearch("watering tomatoes");
	await app.run("memory.runningNotes.delete", { ids: [notes?.[0]?.id] });
	await holds("watering tomatoes", 1);
	const gone = await tool(laptop, "memory_read", {
		address: `note:${notes?.[0]?.id}`,
	});
	expect(gone.isError).toBe(true);
});
