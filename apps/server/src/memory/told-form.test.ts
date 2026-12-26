import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryProjectSummary, SummaryReply } from "@neo/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { startForm } from "./summary.js";

// What `summary` says in its new form, the block a current plugin gives the model as it is, and the owner's preview of it.
// Made-up names, notes and conversations only.

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-told-"));
	app = await startMemoryApp(join(dir, "memory"), { logs: [] });
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const WISH =
	"From today the report is in German and the code stays in English.";

/** A computer that writes notes, with one session: a decision, a change and a summary. */
async function noted() {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const computer = await app.computer("laptop");
	const folder = computer.folder("planner");
	await folder.answer("yes");
	await folder.send("ext-1", [{ ...message("u1", WISH), typed: true }]);
	const hello = (await folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	await app.post(
		"notes",
		{
			v: 1,
			localId: folder.localId,
			session: "ext-1",
			yesAt: hello.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT - 3000,
					kind: "decision",
					title: "Language of the report",
					text: "German report, English code.",
					quote: WISH,
					quoteRow: "u1",
				},
				{
					id: randomUUID(),
					at: AT - 2000,
					kind: "change",
					title: "Watering times shown in local time",
					text: "The list uses the zone of the garden.",
				},
			],
			summary: {
				id: randomUUID(),
				at: AT - 1000,
				asked: "Local times in the list.",
				done: "Times are shown in local time.",
				learned: "",
				next: "",
			},
		},
		computer.token,
	);
	const summary = async () =>
		(
			await app.post(
				"summary",
				{ v: 1, localId: folder.localId },
				computer.token,
			)
		).json() as SummaryReply;
	return { computer, folder, summary };
}

test("summary carries the block of a session's start, and its parts for after a compaction", async () => {
	const s = await noted();
	const reply = await s.summary();
	const form = reply.form;
	expect(form).toMatchObject({ notes: 1, decisions: 1 });
	expect(form?.text).toContain('Project "planner". Partly written by a model');
	expect(form?.text).toContain(`- "${WISH}" (`);
	expect(form?.text).toMatch(/\[#1\]\n/);
	expect(form?.text).toContain("- Done: Times are shown in local time.");
	expect(form?.text).toMatch(
		/- \d\d-\d\d \d\d:\d\d changed: Watering times shown in local time \[#2\]/,
	);
	// the decision stands among the decisions, not a second time among the steps
	expect(form?.text).not.toContain("decided: Language of the report");
	expect(form?.said).toEqual([
		{ at: AT - 3000, quote: WISH, number: 1, note: expect.any(String) },
	]);
	expect(form?.facts).toEqual([]);
	// the reply of before stays for a plugin that reads it
	expect(reply.notes).toContain("Recent notes:");
});

test("a note call asks for the decisions and the files' notes, and gets no text", async () => {
	const s = await noted();
	const hello = (await s.folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	await app.post(
		"notes",
		{
			v: 1,
			localId: s.folder.localId,
			session: "ext-1",
			yesAt: hello.projects[0]?.yesAt,
			notes: [
				{
					id: randomUUID(),
					at: AT,
					kind: "change",
					title: "Beds are sorted by name",
					text: "Made up.",
					files: ["src/beds.ts"],
				},
			],
		},
		s.computer.token,
	);
	const reply = (
		await app.post(
			"summary",
			{ v: 1, localId: s.folder.localId, brief: true },
			s.computer.token,
		)
	).json() as SummaryReply;
	expect(reply).toMatchObject({ text: "", answer: "yes" });
	expect(reply.project).toEqual(expect.any(String));
	expect(reply.notes).toBeUndefined();
	expect(reply.form).toMatchObject({
		text: "",
		said: [{ quote: WISH, number: 1, note: expect.any(String) }],
		files: [{ file: "src/beds.ts", notes: [{ kind: "change" }] }],
	});
});

test("the block's parts name the files of the notes that stand, three notes to a file", async () => {
	const s = await noted();
	const hello = (await s.folder.hello()).json() as {
		projects: { yesAt?: number }[];
	};
	const note = (at: number, title: string, more: object = {}) => ({
		id: randomUUID(),
		at: AT + at,
		kind: "change",
		title,
		text: "Made up.",
		files: ["src/beds.ts"],
		...more,
	});
	const old = note(1, "Beds are kept in memory");
	const notes = [
		old,
		note(2, "Beds are sorted by name"),
		note(3, "Beds carry a number"),
		note(4, "Beds have a season"),
		note(5, "Beds are kept in a file", {
			replaces: [old.id],
			files: ["src/beds.ts", "src/store.ts"],
		}),
	];
	await app.post(
		"notes",
		{
			v: 1,
			localId: s.folder.localId,
			session: "ext-1",
			yesAt: hello.projects[0]?.yesAt,
			notes,
		},
		s.computer.token,
	);
	const files = (await s.summary()).form?.files ?? [];
	expect(files.map((f) => f.file)).toEqual(["src/beds.ts", "src/store.ts"]);
	expect(files[0]?.notes.map((n) => n.title)).toEqual([
		"Beds are kept in a file",
		"Beds have a season",
		"Beds carry a number",
	]);
	expect(files[1]?.notes).toEqual([
		{
			n: expect.any(Number),
			kind: "change",
			title: "Beds are kept in a file",
		},
	]);
});

/** One note of this computer, with its own id and the developer's words. */
const port = (at: number, number: number, more: object = {}) => ({
	id: randomUUID(),
	at: AT + at,
	kind: "decision",
	title: `The port is ${number}`,
	text: "Which port the server takes.",
	quote: `Use port ${number} for the server.`,
	...more,
});

test("a decision of the asking computer comes with its id, and a later session's note takes its place", async () => {
	const s = await noted();
	const say = async (session: string, note: ReturnType<typeof port>) => {
		await s.folder.send(session, [
			{ ...message(`u-${session}`, note.quote), typed: true },
		]);
		const hello = (await s.folder.hello()).json() as {
			projects: { yesAt?: number }[];
		};
		await app.post(
			"notes",
			{
				v: 1,
				localId: s.folder.localId,
				session,
				yesAt: hello.projects[0]?.yesAt,
				notes: [{ ...note, quoteRow: `u-${session}` }],
			},
			s.computer.token,
		);
	};
	const older = port(1, 3000);
	await say("ext-2", older);
	const first = (await s.summary()).form?.said;
	expect(first?.[0]).toMatchObject({ quote: older.quote, note: older.id });
	// a session later, the computer names the older one by the id neod told it
	await say("ext-3", port(2, 4100, { replaces: [first?.[0]?.note] }));
	const form = (await s.summary()).form;
	expect(form?.said.map((d) => d.quote)).toEqual([
		"Use port 4100 for the server.",
		WISH,
	]);
	expect(form?.text).not.toContain("3000");
});

test("another computer's decision comes without an id: it cannot be taken back from here", () => {
	const decided = (device: string) => ({
		id: randomUUID(),
		noteId: randomUUID(),
		device,
		project: "p",
		session: "s",
		by: "computer" as const,
		kind: "decision" as const,
		title: "The port",
		text: "",
		files: [],
		quote: "Use port 3000 for the server.",
		first: null,
		last: null,
		at: AT,
	});
	const [mine, theirs] = [decided("d1"), decided("d2")];
	const form = startForm(
		{
			forForm: () => ({
				summary: null,
				notes: [],
				filed: [],
				decisions: [mine, theirs],
			}),
			numberOf: () => 1,
		},
		{ id: "p", name: "planner" },
		"tag",
		() => true,
		() => "laptop",
		[],
		[],
		"UTC",
		"d1",
	);
	expect(form.said.map((d) => d.note)).toEqual([mine.noteId, undefined]);
});

/** The two texts without their random tags. */
const untagged = (text: string) => text.replace(/tag="[^"]*"/g, "");

/** What the owner is shown of the one project. */
async function preview() {
	const [project] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	return app.get<{ text: string; after: { text: string } | null }>(
		"memory.facts.told",
		{ project: project?.id },
	);
}

test("the preview of an Only facts project is what its session gets", async () => {
	await app.confirm();
	await app.run("memory.runningNotes.set", { who: "computer" });
	const computer = await app.computer("laptop");
	const folder = computer.folder("planner");
	await folder.answer("facts");
	await app.post(
		"remember",
		{
			v: 1,
			localId: folder.localId,
			text: "Beds are stored in beds.json.",
			by: "command",
		},
		computer.token,
	);
	const reply = (
		await app.post("summary", { v: 1, localId: folder.localId }, computer.token)
	).json() as SummaryReply;
	expect(reply.form).toBeUndefined();
	const told = await preview();
	expect(told.text).toContain("Beds are stored in beds.json.");
	expect(untagged(told.text)).toBe(untagged(reply.text));
	expect(told.after).toBeNull();
});

test("the owner's preview is that block", async () => {
	const s = await noted();
	const told = await preview();
	expect(untagged(told.text)).toBe(
		untagged((await s.summary()).form?.text ?? ""),
	);
	expect(told.text).toContain("Decisions and wishes of the person");
	expect(told.after?.text).toContain("this session before it was compacted");
	expect(told.after?.text).toContain("This session so far:");
	expect(told.after?.text).toContain(
		"Watering times shown in local time [#2] — The list uses the zone of the garden.",
	);
});
