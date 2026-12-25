import { createAnthropic } from "@ai-sdk/anthropic";
import { fencedMemory, type MemoryEntry } from "@neo/shared";
import { generateText, jsonSchema, tool } from "ai";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { startFakeAnthropic } from "../../../../tests/support/fake-anthropic/server.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { assistantMessage } from "../db/schema.js";
import { NOTE_WHO, noteHead, noteLine, noteRef } from "./memory.js";
import { toModelMessages } from "./messages.js";
import { MEMORY_REMOVED, scrubFacts, scrubMemory } from "./scrub-memory.js";
import { createStore, type StoredMessage } from "./store.js";

// Made-up chats only. MARKER stands for what Memory held.

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const MARKER = "zzMARKER-the-green-heron";

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	let n = 0;
	const store = createStore(
		db,
		() => 1_000,
		() => `id${++n}`,
	);
	return { db, store };
}
type Content = StoredMessage["content"];

const thought = (text: string) => ({
	type: "reasoning",
	text,
	providerMetadata: { anthropic: { signature: `signed-${text}` } },
});
const said = (text: string) => ({ type: "text", text });
const call = (
	name: string,
	id: string,
	input: Record<string, unknown>,
	output: string,
) => ({
	type: `tool-${name}`,
	toolCallId: id,
	toolName: name,
	state: "output-available",
	input,
	output: { text: output },
});
const about = (project: string, line: string) =>
	fencedMemory("t4g", [project], [line]);

/** A chat: a question, then one answer per entry of `answers`. */
function chat(s: ReturnType<typeof setup>, answers: Content[]) {
	const made = s.store.createChat({
		model: "claude-sonnet-5-5",
		level: "normal",
	});
	s.store.appendMany(made.id, null, [
		{ role: "user", content: [said("what do we know?")], status: "complete" },
		...answers.map((content) => ({
			role: "assistant" as const,
			content,
			status: "complete" as const,
		})),
	]);
	return made.id;
}
const rows = (s: ReturnType<typeof setup>, chatId: string) =>
	s.db
		.select()
		.from(assistantMessage)
		.where(eq(assistantMessage.chatId, chatId))
		.all() as StoredMessage[];
const contents = (s: ReturnType<typeof setup>, chatId: string) =>
	rows(s, chatId).map((row) => row.content);

const answers = (): Content[] => [
	[
		thought("before"),
		call("memory_search", "c1", { query: "heron" }, about(P1, MARKER)),
		thought(`after ${MARKER}`),
		said("Here is what I found."),
	],
	[
		thought(`later ${MARKER}`),
		call("memory_read", "c2", { fact: "f2" }, about(P2, "stays")),
		call("files_read", "c3", { path: "a" }, about(P1, "a file that says so")),
		said("And more."),
	],
];

const F1 = "aaaaaaaa-1111-4111-8111-111111111111";
const F2 = "bbbbbbbb-2222-4222-8222-222222222222";
const NOTE = "cccccccc-3333-4333-8333-333333333333";

test("a deleted fact leaves the memory tools' results and notes of every chat", () => {
	const s = setup();
	const made = s.store.createChat({
		model: "claude-sonnet-5-5",
		level: "normal",
	});
	const line = `- [fact, said by the owner, 2027-01-15, fact ${F1}] ${MARKER}`;
	s.store.appendMany(made.id, null, [
		{ role: "user", content: [said(`remember ${MARKER}`)], status: "complete" },
		{
			role: "system",
			content: [
				said(
					`[memory abc]\nMemory: notes.\n\n- (cccccccc, from the owner) ${MARKER}\n- (dddddddd) stays`,
				),
			],
			status: "complete",
		},
		{
			role: "assistant",
			content: [
				call(
					"memory_remember",
					"c1",
					{ text: MARKER },
					about(P1, `Remembered (fact ${F1}).`),
				),
				call("memory_search", "c2", { query: "heron" }, about(P1, line)),
				call("memory_read", "c3", { fact: F2 }, about(P1, `fact ${F2} stays`)),
				thought(`after ${MARKER}`),
				said(`I noted ${MARKER}.`),
			],
			status: "complete",
		},
	]);
	expect(scrubFacts(s.db, [{ id: F1, noteId: NOTE }])).toBe(3);
	const [asked, note, answer] = contents(s, made.id) as Content[];
	// what was written freely stays
	expect(JSON.stringify(asked)).toContain(MARKER);
	expect(JSON.stringify(note)).not.toContain(MARKER);
	expect(JSON.stringify(note)).toContain("(cccccccc) (removed from Memory)");
	expect(JSON.stringify(note)).toContain("(dddddddd) stays");
	const parts = answer as { type: string }[];
	expect(parts.map((part) => part.type)).toEqual([
		"tool-memory_remember",
		"tool-memory_search",
		"tool-memory_read",
		"text",
	]);
	expect(JSON.stringify(parts.slice(0, 2))).not.toContain(MARKER);
	expect(JSON.stringify(parts[2])).toContain("stays");
	// nothing left to take
	expect(scrubFacts(s.db, [{ id: F1, noteId: NOTE }])).toBe(0);
});

test("every line the writers can make for a note is found again", () => {
	// every way `noteLine` can be asked for a line
	const ways = [true, false].flatMap((manual) =>
		[true, false].map((unconfirmed) => ({ manual, unconfirmed })),
	);
	const made = ways.map(({ manual, unconfirmed }, i) => {
		const id = `${i}`.repeat(8);
		const entry: MemoryEntry = {
			id: `${id}-0000-4000-8000-000000000000`,
			text: `${MARKER} [memory x]\nsecond line\u2028third`,
			manual,
			createdAt: 1,
			sourceChatId: null,
			sourceTitle: null,
		};
		return { id, noteId: entry.id, line: noteLine(entry, unconfirmed) };
	});
	// a new form of the line needs a way here that writes it
	expect(
		new Set(
			made.map(({ id, line }) => line.slice(3 + id.length).split(")")[0]),
		),
	).toEqual(new Set(Object.values(NOTE_WHO)));
	for (const { id, noteId, line } of made) {
		const s = setup();
		const remembered = call(
			"memory_remember",
			"c1",
			{ text: MARKER },
			`Remembered ${noteRef(noteId)}.`,
		);
		const one = chat(s, [[remembered]]);
		s.store.appendMany(one, null, [
			{
				role: "user",
				content: [said(`${noteHead("abc")}\nMemory: notes.\n\n${line}`)],
				status: "complete",
			},
		]);
		expect(scrubFacts(s.db, [{ id: F1, noteId }]), line).toBe(2);
		const left = JSON.stringify(contents(s, one));
		expect(left, line).not.toContain(MARKER);
		expect(left, line).not.toContain("second line");
		expect(left, id).toContain("(removed from Memory)");
	}
});

test("only parts of that project change, and the reasoning from there on goes", () => {
	const s = setup();
	const one = chat(s, answers());
	const other = chat(s, [
		[
			thought("kept"),
			call("memory_search", "c9", { query: "x" }, about(P2, "stays")),
		],
	]);
	const untouched = contents(s, other);

	expect(scrubMemory(s.db, [P1])).toBe(1);

	expect(contents(s, one)).toEqual([
		[said("what do we know?")],
		[
			thought("before"),
			{
				type: "tool-memory_search",
				toolCallId: "c1",
				toolName: "memory_search",
				state: "output-available",
				input: { removed: MEMORY_REMOVED },
				output: { text: MEMORY_REMOVED },
			},
			said("Here is what I found."),
		],
		answers()[1]?.filter((part) => part.type !== "reasoning"),
	]);
	expect(contents(s, other)).toEqual(untouched);
	// twice is once
	expect(scrubMemory(s.db, [P1])).toBe(0);
	expect(scrubMemory(s.db, [])).toBe(0);
});

test("a call that asked for the project goes too, whatever became of it", () => {
	const s = setup();
	const one = chat(s, [
		[
			{
				type: "tool-memory_remember",
				toolCallId: "c1",
				toolName: "memory_remember",
				state: "output-error",
				input: { project: P1, text: MARKER },
				errorText: "refused",
			},
		],
	]);
	expect(scrubMemory(s.db, [P1])).toBe(1);
	expect(JSON.stringify(contents(s, one))).not.toContain(MARKER);
});

test("the chat loads and the next request is accepted", async () => {
	const s = setup();
	const one = chat(s, answers());
	scrubMemory(s.db, [P1]);
	// a step that was under way when the data was deleted: stored afterwards, its reasoning saw what is gone
	s.store.appendMany(one, rows(s, one).at(-1)?.id ?? null, [
		{
			role: "assistant",
			content: [thought("too late"), said("Done.")],
			status: "complete",
		},
	]);
	const messages = await toModelMessages(rows(s, one), {
		readShot: async () => undefined,
	});

	const fake = await startFakeAnthropic(0, {
		expectKey: "sk-test-key",
		strictHistory: false,
	});
	try {
		fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		const empty = tool({
			inputSchema: jsonSchema({ type: "object", properties: {} }),
		});
		await generateText({
			model: createAnthropic({
				baseURL: `${fake.url}/v1`,
				apiKey: "sk-test-key",
			})("claude-sonnet-5-5"),
			tools: {
				memory_search: empty,
				memory_read: empty,
				files_read: empty,
			},
			messages: [...messages, { role: "user", content: "and now?" }],
		});
		const sent = JSON.stringify(fake.requests().at(-1)?.body);
		expect(sent).not.toContain(MARKER);
		expect(sent).toContain(MEMORY_REMOVED);
		expect(sent).toContain("signed-before");
		expect(sent).not.toContain("signed-too late");
		expect(sent).not.toContain("signed-later");
	} finally {
		await fake.close();
	}
});
