import { MemoryDrawSettings } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createMemory, noteHead, noteLine } from "../../assistant/memory.js";
import { scrubFacts } from "../../assistant/scrub-memory.js";
import { createStore, type NewMessage } from "../../assistant/store.js";
import { createNoteMirror } from "../facts/notes.js";
import { createFacts } from "../facts/store.js";
import { createFactKeys } from "../keys.js";
import { createRawStore } from "../raw-store.js";
import { makeStorage, NOW, type StorageHarness } from "../test-support.js";
import { chatRows } from "./chats.js";
import type { DrawFail, DrawModel } from "./model.js";
import { createDrawQueue } from "./queue.js";
import { writeDrawSettings } from "./settings.js";
import type { DrawCall, DrawnFact } from "./types.js";

// Facts from Assistant chats. A fake model and a made-up shed only.

const MIN = 60_000;
const HOUR = 60 * MIN;

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

const say = (text: string): NewMessage => ({
	role: "user",
	content: [{ type: "text", text, pasted: [] }],
});
const answer = (text: string): NewMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

/** One fact per row, quoting it: what the model claims; the level is not its to say. */
const quoting = (call: DrawCall): DrawnFact[] =>
	call.rows.map((row) => ({
		kind: "decision",
		text: row.text.slice(0, 200),
		quote: row.text.split("\n")[0]?.slice(0, 200) ?? null,
		row: row.number,
		replaces: null,
	}));

function setup(
	settings: { chats?: boolean } = {},
	extra: Partial<Parameters<typeof createDrawQueue>[0]> = {},
) {
	const chats = createStore(h.db, h.clock);
	const facts = createFacts({
		db: h.db,
		keys: createFactKeys(h.secrets),
		clock: h.clock,
	});
	const state = {
		fail: null as DrawFail | null,
		during: async () => {},
	};
	const calls: DrawCall[] = [];
	const model: DrawModel = {
		ready: () => "ready",
		keyed: () => true,
		affords: () => true,
		async draw(call, still) {
			// as the real one does: asked right before anything goes
			if (!still()) return { ok: false, code: "held" };
			calls.push(call);
			await state.during();
			return state.fail
				? { ok: false, code: state.fail }
				: { ok: true, facts: quoting(call) };
		},
	};
	const queue = createDrawQueue({
		db: h.db,
		raw: createRawStore({ db: h.db, keys: h.keys, places: h.places }),
		facts,
		model,
		clock: h.clock,
		...extra,
	});
	writeDrawSettings(
		h.db,
		MemoryDrawSettings.parse({ on: true, ...settings }),
		NOW - HOUR,
	);
	/** A new chat with these messages, in order. */
	function chat(...messages: NewMessage[]) {
		const made = chats.createChat({
			model: "claude-sonnet-5-6",
			level: "normal",
		});
		chats.appendMany(made.id, null, messages);
		return made.id;
	}
	const more = (id: string, ...messages: NewMessage[]) =>
		chats.appendMany(id, chats.getChat(id)?.leafId ?? null, messages);
	const quiet = async () => {
		h.now.value += 20 * MIN;
		await queue.tick();
	};
	const all = () =>
		facts.list({ projects: null, everywhere: true }).facts.reverse();
	return { chats, facts, queue, state, calls, chat, more, quiet, all };
}

const MARKS = {
	tool: "zzTOOLRESULT",
	note: "zzCONTEXTNOTE",
	thought: "zzREASONING",
	file: "zzATTACHMENT",
};

describe("what of a chat goes into a call", () => {
	test("tool results, context notes, reasoning and attachments are never in it", async () => {
		const s = setup();
		const id = s.chat(
			{ role: "system", content: [{ type: "text", text: MARKS.note }] },
			{
				role: "user",
				content: [
					{ type: "text", text: "The shed door sticks" },
					{ type: "file", name: MARKS.file, text: MARKS.file },
				],
			},
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: MARKS.thought },
					{
						type: "tool-files_read",
						toolCallId: "c1",
						state: "output-available",
						input: { path: MARKS.tool },
						output: { text: MARKS.tool },
					},
					{ type: "text", text: "It may need planing" },
				],
			},
		);
		const rows = chatRows(h.db, id, 0);
		expect(rows.map((r) => [r.number, r.kind, r.text, r.typed])).toEqual([
			[1, "message", "The shed door sticks", true],
			[2, "answer", "It may need planing", undefined],
		]);
		await s.quiet();
		const sent = JSON.stringify(s.calls);
		for (const mark of Object.values(MARKS)) expect(sent).not.toContain(mark);
		expect(s.calls[0]?.rows.map((r) => r.who)).toEqual(["owner", "agent"]);
	});

	test("is given only the topic names of projects that may be sent", async () => {
		const asked: (readonly string[] | null)[] = [];
		const s = setup(
			{},
			{
				sendable: () => ["p1"],
				topics: {
					names: (_project, sight) => {
						asked.push(sight);
						return [];
					},
					assign: () => {},
				},
			},
		);
		s.chat(say("The shed door sticks"));
		await s.quiet();
		expect(asked).toEqual([["p1"]]);
	});

	test("secrets are taken out", () => {
		const s = setup();
		const token = `ghp_${"a1".repeat(18)}`;
		const id = s.chat(say(`use ${token} for the shed`));
		expect(chatRows(h.db, id, 0)[0]?.text).not.toContain(token);
	});

	test("only the branch the chat shows is read", () => {
		const s = setup();
		const id = s.chat(say("Paint it red"), answer("Red it is"));
		const [first] = s.chats.path(id, s.chats.getChat(id)?.leafId as string);
		// the owner says it differently: the first message is edited
		s.chats.appendMany(id, first?.parentId ?? null, [say("Paint it green")]);
		expect(chatRows(h.db, id, 0).map((r) => r.text)).toEqual([
			"Paint it green",
		]);
	});
});

describe("drawing from a chat", () => {
	/** Long enough for four calls. */
	const long = () =>
		Array.from({ length: 9 }, (_, i) =>
			say(`${i} ${"the shed door sticks ".repeat(2_400)}`),
		);

	test("a long chat is drawn in four calls", async () => {
		const s = setup();
		s.chat(...long());
		await s.quiet();
		expect(s.calls).toHaveLength(4);
	});

	test.each([
		["is deleted", (id: string) => createStore(h.db, h.clock).deleteChat(id)],
		[
			"may no longer be read",
			() =>
				writeDrawSettings(
					h.db,
					MemoryDrawSettings.parse({ on: true, chats: false }),
					NOW,
				),
		],
	])("no further call goes once the chat %s", async (_, change) => {
		const s = setup();
		const id = s.chat(...long());
		s.state.during = async () => void change(id);
		await s.quiet();
		expect(s.calls).toHaveLength(1);
		expect(s.all()).toEqual([]);
	});

	test("what is deleted is in no later call", async () => {
		const s = setup();
		const known = (text: string) =>
			s.facts.add({
				project: null,
				kind: "decision",
				text,
				level: "owner",
				origin: "app",
				source: { type: "none" },
				happenedAt: NOW,
			}).fact?.id as string;
		const gate = known("the gate opens inward");
		known("no water in frost");
		s.chat(...long());
		s.state.during = async () => {
			if (s.calls.length === 1) s.facts.delete([gate]);
		};
		await s.quiet();
		expect(s.calls).toHaveLength(4);
		expect(s.calls[0]?.known).toHaveLength(2);
		for (const call of s.calls.slice(1))
			expect(call.known.map((fact) => fact.text)).toEqual([
				"no water in frost",
			]);
	});

	test("is due 20 quiet minutes after its last message, once", async () => {
		const s = setup();
		const id = s.chat(say("The shed key hangs behind the door"));
		h.now.value += 10 * MIN;
		await s.queue.tick();
		expect(s.calls).toHaveLength(0);
		await s.quiet();
		expect(s.all()).toMatchObject([
			{
				project: null,
				origin: "chat",
				level: "said",
				source: { type: "chat", chat: id },
			},
		]);
		await s.quiet();
		expect(s.calls).toHaveLength(1);

		// only what came since
		h.now.value += MIN;
		s.more(id, say("The roof is new"));
		await s.quiet();
		expect(s.calls[1]?.rows.map((r) => r.text)).toEqual(["The roof is new"]);
	});

	test("only the owner's typed words give said", async () => {
		const s = setup();
		s.chat(
			say(
				"Look at this:\n```\nwe always deploy the shed on fridays\n```\n\nThoughts?",
			),
			answer("The shed gate should stay shut"),
		);
		await s.quiet();
		expect(s.all().map((f) => f.level)).toEqual(["seen", "seen"]);
	});

	test("pasted words, and those of a client that does not say, give seen", async () => {
		const s = setup();
		const line = "We always deploy the shed on fridays.";
		s.chat(
			{
				role: "user",
				content: [
					{ type: "text", text: line, pasted: [{ at: 0, text: line }] },
				],
			},
			answer("ok"),
		);
		s.chat({
			role: "user",
			content: [{ type: "text", text: "The gate is always kept shut." }],
		});
		await s.quiet();
		expect(
			s
				.all()
				.filter((f) => f.quote !== "ok")
				.map((f) => f.level),
		).toEqual(["seen", "seen"]);
	});

	test("an answer that looked in Memory is not read", async () => {
		const s = setup();
		const id = s.chat(say("What about the shed?"), {
			role: "assistant",
			content: [
				{
					type: "tool-memory_search",
					toolCallId: "c1",
					state: "output-available",
					input: { query: "shed" },
					output: { text: "notes" },
				},
				{ type: "text", text: "The notes say the roof is new" },
			],
		});
		expect(chatRows(h.db, id, 0).map((r) => r.text)).toEqual([
			"What about the shed?",
		]);
	});

	test("a drawing changes and replaces nothing that somebody wrote", async () => {
		const s = setup();
		const note = s.facts.add({
			project: null,
			kind: "decision",
			text: "Paint the shed green",
			level: "guess",
			origin: "assistant",
			source: { type: "none" },
			happenedAt: NOW - HOUR,
		}).fact;
		s.facts.add({
			project: null,
			kind: "decision",
			text: "The hall stays white",
			level: "said",
			origin: "note",
			source: { type: "none" },
			happenedAt: NOW - HOUR,
		});
		const same = s.facts.add({
			project: null,
			kind: "decision",
			text: "Paint the shed green",
			quote: "Paint the shed green",
			level: "said",
			origin: "chat",
			source: { type: "chat", chat: "c1", message: "m1" },
			happenedAt: NOW,
		});
		expect(same).toMatchObject({
			outcome: "known",
			fact: { id: note?.id, origin: "assistant", level: "guess" },
		});
		const hall = s.facts
			.list({ projects: null, everywhere: true })
			.facts.find((f) => f.origin === "note");
		const against = s.facts.add({
			project: null,
			kind: "decision",
			text: "The hall is painted blue",
			level: "said",
			origin: "chat",
			source: { type: "chat", chat: "c1", message: "m2" },
			happenedAt: NOW,
			replaces: hall?.id,
		});
		expect(against.outcome).toBe("contradiction");
	});

	test("with chats off nothing is read", async () => {
		const s = setup({ chats: false });
		s.chat(say("The shed key hangs behind the door"));
		await s.quiet();
		expect(s.calls).toHaveLength(0);
	});

	test("what was said before drawing was switched on is not read", async () => {
		const s = setup();
		h.now.value = NOW - 2 * HOUR;
		const id = s.chat(say("An old secret of the shed"));
		h.now.value = NOW;
		s.more(id, say("The roof is new"));
		await s.quiet();
		expect(s.calls[0]?.rows.map((r) => r.text)).toEqual(["The roof is new"]);
	});

	test("a chat whose answer is still being written waits", async () => {
		const s = setup();
		s.chat(say("The roof is new"), {
			role: "assistant",
			status: "streaming",
			content: [{ type: "text", text: "Good" }],
		});
		await s.quiet();
		expect(s.calls).toHaveLength(0);
	});

	test("a failure is tried again later, and after four the chat is set aside", async () => {
		const s = setup();
		s.chat(say("The roof is new"));
		s.state.fail = "api";
		for (let hour = 0; hour < 40; hour++) {
			h.now.value += HOUR;
			await s.queue.tick();
		}
		expect(s.calls).toHaveLength(4);
		s.state.fail = null;
		s.queue.retryAll();
		await s.quiet();
		expect(s.all()).toHaveLength(1);
	});

	test("a chat deleted while the model read it leaves nothing", async () => {
		const s = setup();
		const id = s.chat(say("The roof is new"));
		s.state.during = async () => {
			s.chats.deleteChat(id);
		};
		await s.quiet();
		expect(s.all()).toEqual([]);
	});

	test("a deleted chat takes its drawn facts, not what was remembered", async () => {
		const s = setup();
		const id = s.chat(say("The roof is new"));
		await s.quiet();
		const remembered = s.facts.add({
			project: null,
			kind: "fact",
			text: "The shed key hangs behind the door",
			quote: "remember the shed key",
			level: "said",
			origin: "assistant",
			source: { type: "chat", chat: id, message: "m1" },
			happenedAt: h.now.value,
		}).fact;
		s.facts.removeFor({ chat: id });
		s.chats.deleteChat(id);
		expect(s.all()).toMatchObject([{ id: remembered?.id, quote: null }]);
	});

	test("a deleted chat takes the copies other chats hold of its facts", async () => {
		const s = setup();
		// the facts as the server wires them: notes beside them, and copies taken out of chats
		const facts = createFacts({
			db: h.db,
			keys: createFactKeys(h.secrets),
			clock: h.clock,
			mirror: createNoteMirror(h.db),
			forgotten: (gone) => void scrubFacts(h.db, gone),
		});
		const from = s.chat(say("The shed key hangs behind the door"));
		const fact = facts.add({
			project: null,
			kind: "fact",
			text: "zzKEY behind the door",
			quote: null,
			level: "seen",
			// what the Assistant noted on its own: a note too, and it goes with its chat
			origin: "assistant",
			source: { type: "chat", chat: from, message: "m1" },
			happenedAt: NOW,
		}).fact;
		const [note] = createMemory(h.db, h.clock).list();
		if (!fact || !note) throw new Error("no note was made");
		// another chat was told of it, and looked it up
		const other = s.chat(
			say(`${noteHead("abc")}\nMemory: notes.\n\n${noteLine(note, true)}`),
			{
				role: "assistant",
				content: [
					{
						type: "tool-memory_search",
						toolCallId: "c1",
						state: "output-available",
						input: { query: "key" },
						output: { text: `- ${fact.text}, fact ${fact.id}` },
					},
				],
			},
		);
		const held = () =>
			JSON.stringify(
				s.chats.path(other, s.chats.getChat(other)?.leafId as string),
			);
		expect(held()).toContain("zzKEY");
		facts.removeFor({ chat: from });
		s.chats.deleteChat(from);
		expect(held()).not.toContain("zzKEY");
	});
});
