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
async function sends(
	name: string,
	word: string,
	noteId: string = randomUUID(),
) {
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
					id: noteId,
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
	return Object.assign(computer, { planner: folder });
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

test("says of a note that a newer one took its place", async () => {
	const first = randomUUID();
	const laptop = await sends("laptop", "tomatoes", first);
	const folder = laptop.planner;
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	const res = await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-laptop",
			yesAt: heard.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 500,
					kind: "change",
					title: "Watering tomatoes moved",
					text: "The watering plan of tomatoes runs at noon.",
					replaces: [first],
				},
			],
		},
		laptop.token,
	);
	expect(res.json()).toMatchObject({ stored: 1 });
	await holds("watering tomatoes", 3);

	const found = (
		await tool(laptop, "memory_search", { query: "watering tomatoes" })
	).text.split("\n");
	const old = found.find((line) => line.includes("at dawn")) as string;
	const newer = found.find((line) => line.includes("at noon")) as string;
	const address = /memory_read (note:[A-Za-z0-9-]+)/.exec(newer)?.[1] as string;
	expect(old).toContain(`replaced by ${address}`);
	expect(newer).not.toContain("replaced");
	const of = /memory_read (note:[A-Za-z0-9-]+)/.exec(old)?.[1] as string;
	const read = await tool(laptop, "memory_read", { address: of });
	expect(read.text).toContain(`Replaced by ${address}`);
});

test("a decision is found by the developer's words and read with them", async () => {
	const laptop = await sends("laptop", "tomatoes");
	const words = "The beds are watered before sunrise, never at noon.";
	const folder = laptop.planner;
	await folder.send("ext-laptop", [
		{ ...message("u2", words), typed: true as const },
	]);
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-laptop",
			yesAt: heard.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 500,
					kind: "decision",
					title: "When the watering runs",
					text: "It runs early.",
					quote: words,
					quoteRow: "u2",
				},
			],
		},
		laptop.token,
	);
	// the word is in their sentence alone
	await expect
		.poll(async () => (await appSearch("sunrise")).notes?.[0]?.title)
		.toBe("When the watering runs");
	const [found] = (await appSearch("sunrise")).notes ?? [];
	const read = await tool(laptop, "memory_read", {
		address: `note:${found?.id}`,
	});
	expect(read.text).toContain(`The developer's words: "${words}"`);
});

test("a note is named by its short number, alone or with its project", async () => {
	const laptop = await sends("laptop", "tomatoes");
	await holds("watering tomatoes", 2);
	const found = (
		await tool(laptop, "memory_search", { query: "watering tomatoes" })
	).text;
	// the number with its project: it counts within that one
	const [planner] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	expect(found).toContain(`(#1, project ${planner?.id})`);
	expect((await tool(laptop, "memory_read", { address: "#1" })).text).toContain(
		"Watering tomatoes",
	);
	expect((await tool(laptop, "memory_read", { address: "#99" })).isError).toBe(
		true,
	);

	// a second project has a #1 of its own
	const folder = laptop.folder("shed");
	await folder.answer("yes", {
		repository: "https://git.example.com/user/shed",
	});
	await folder.send("ext-shed", [message("u9", "a row about the roof")]);
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-shed",
			yesAt: heard.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 1000,
					kind: "found",
					title: "The roof leaks",
					text: "It leaks by the door.",
				},
			],
		},
		laptop.token,
	);
	const both = (await tool(laptop, "memory_read", { address: "#1" })).text;
	expect(both).toContain("more than one");
	expect(both.match(/note:[A-Za-z0-9-]+/g)).toHaveLength(2);
	const projects = await app.get<{ id: string; name: string }[]>(
		"memory.projects.list",
	);
	const shed = projects.find((p) => p.name === "shed")?.id;
	expect(
		(await tool(laptop, "memory_read", { address: "#1", project: shed })).text,
	).toContain("The roof leaks");
});

/** One more note of `computer`, in a project of its own called `name`. */
async function alone(
	computer: Awaited<ReturnType<MemoryApp["computer"]>>,
	name: string,
	title: string,
) {
	const folder = computer.folder(name);
	await folder.answer("yes", {
		repository: `https://git.example.com/user/${name}`,
	});
	await folder.send(`ext-${name}`, [message("u9", "a row about the roof")]);
	const heard = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	await app.post(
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
					title,
					text: "Made up.",
				},
			],
		},
		computer.token,
	);
}

test("a short number opens nothing this computer may not see, and names nothing of it", async () => {
	// the laptop's note is #1 of the project both send to
	await sends("laptop", "tomatoes");
	const tower = await sends("tower", "pumpkins");
	await holds("watering", 4);
	const [planner] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	const unknown = await tool(tower, "memory_read", { address: "#99" });
	expect(unknown.isError).toBe(true);
	for (const address of [{ address: "#1" }, { project: planner?.id }]) {
		const hidden = await tool(tower, "memory_read", {
			address: "#1",
			...address,
		});
		expect(hidden).toEqual(unknown);
	}

	// its own project has a #1 too: that one alone is read
	await alone(tower, "shed", "The roof leaks");
	const own = await tool(tower, "memory_read", { address: "#1" });
	expect(own.text).toContain("The roof leaks");
	expect(own.text).not.toContain("tomatoes");

	// and where two of its own carry the number, only those are named
	await alone(tower, "greenhouse", "A pane is loose");
	const both = await tool(tower, "memory_read", { address: "#1" });
	expect(both.text.match(/note:[A-Za-z0-9-]+/g)).toHaveLength(2);
	expect(both.text).not.toContain("tomatoes");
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
