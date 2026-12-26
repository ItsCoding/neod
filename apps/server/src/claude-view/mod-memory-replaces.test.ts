// A note may take the place of earlier ones: where a value has changed since, the note of what holds now names them. The
// computer gives the model short names, sends neod the ids, and gives nothing of a replaced note back. Made-up projects
// only.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryDevice, memoryProject, memorySession } from "../db/schema.js";
import { createDecisionLog } from "../memory/decisions.js";
import { createNoteKeys } from "../memory/keys.js";
import { createRunningNotes } from "../memory/running/store.js";
import { toldNotes } from "../memory/summary.js";
import { makeStorage, type StorageHarness } from "../memory/test-support.js";
import {
	answered,
	type Computer,
	claudeCode,
	DIR,
	type ModelCall,
	pass,
	SESSION,
} from "./mod-memory-harness.js";
import {
	edited,
	LONG,
	MINUTE,
	noteCalls,
	notes,
	OTHER,
	ran,
	say,
	session,
	summaries,
	typed,
	work,
	write,
} from "./mod-memory-session.js";

interface Said {
	title: string;
	replaces?: unknown;
	done?: string;
}

/** What the model says of each turn, by the number in what the developer typed there. */
function model(turns: Record<number, Said>) {
	return (call: ModelCall) => {
		const record = call.prompt.split("</session>")[0] ?? "";
		const turn = Number(
			record
				.match(/TURN\d+/g)
				?.at(-1)
				?.slice(4),
		);
		const said = turns[turn];
		return answered({
			notes: said
				? [
						{
							kind: "change",
							title: said.title,
							text: `${said.title}.`,
							...(said.replaces ? { replaces: said.replaces } : {}),
						},
					]
				: [],
			session: {
				asked: "Set the server up",
				done: said?.done ?? "",
				learned: "",
				next: "",
			},
		});
	};
}

type Session = Awaited<ReturnType<typeof session>>;

/** One turn of 20 seconds whose message says which it is. */
async function turn(s: Session, number: number) {
	await s.claude.turnStart();
	write(s.pc, work(s.pc, `TURN${number} ${LONG}`));
	await pass(s.pc, 20_000);
	await s.claude.turn();
}

/** `brief` of each request for a session's text. */
const briefs = (s: Session) =>
	s.neod.sent
		.filter((sent) => sent.url.endsWith("/summary"))
		.map((sent) => JSON.parse(sent.body).brief);

const earlier = (call: ModelCall | undefined) =>
	/<earlier>\n([\s\S]*?)\n<\/earlier>/.exec(call?.prompt ?? "")?.[1] ?? "";
const appended = (pc: Computer) =>
	pc.appended
		.map((a) => a.message.content.map((c) => c.text).join(""))
		.join("\n");

const OLD = "The server listens on port 3000";
const NEW = "The server listens on port 4100";

describe("a note that takes the place of another", () => {
	it("names it by the short name it was given, and neod gets its id", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: OLD },
			2: { title: NEW, replaces: ["n1"] },
		});
		await turn(s, 1);
		await turn(s, 2);
		await pass(s.pc, MINUTE);
		const [first, second] = notes(s.neod);
		expect(first?.replaces).toBeUndefined();
		expect(second?.replaces).toEqual([first?.id]);
		const call = noteCalls(s.pc)[1];
		expect(call?.system).toContain("`replaces`");
		expect(JSON.stringify(call?.schema)).toContain('"replaces"');
		// a note call asks neod only for what it needs
		expect(briefs(s).at(-1)).toBe(true);
	});

	/** A model that keeps these words of the developer's as a decision. */
	const decided = (quote: string, replaces?: string[]) => () =>
		answered({
			notes: [
				{
					kind: "decision",
					title: "The port of the server",
					text: "Which port the server takes.",
					quote,
					...(replaces ? { replaces } : {}),
				},
			],
			session: { asked: "The port", done: "", learned: "", next: "" },
		});

	it("keeps the sentence that says what holds from now on in place of the earlier one", async () => {
		const older = "Let the catalogue server listen on port 4310.";
		const newer = "Use 4377 instead, and let PORT override it.";
		const s = await session();
		s.pc.model = decided(older);
		await s.turn([typed(s.pc, `${LONG}\n${older}`), say(s.pc, "Done.")]);
		await pass(s.pc, 2 * MINUTE);
		s.pc.model = decided(newer, ["n1"]);
		await s.turn([
			typed(
				s.pc,
				`${LONG}\nPort 4310 is already used on my machine by another tool. ${newer}`,
			),
			say(s.pc, "Done."),
		]);
		await pass(s.pc, 2 * MINUTE);
		const [first, second] = notes(s.neod);
		expect(first?.quote).toBe(older);
		expect(second).toMatchObject({ quote: newer, replaces: [first?.id] });
	});

	it("names a decision of this session however many notes came after it", async () => {
		const older = "Use port 3000 for the server.";
		const newer = "Use port 4100 for the server.";
		const s = await session();
		s.pc.model = decided(older);
		await s.turn([typed(s.pc, older), say(s.pc, "Done.")]);
		await pass(s.pc, 2 * MINUTE);
		let other = 0;
		s.pc.model = () =>
			answered({
				notes: Array.from({ length: 5 }, () => ({
					kind: "change",
					title: `Change ${++other}`,
					text: "Made up.",
				})),
				session: { asked: "The port", done: "", learned: "", next: "" },
			});
		for (let i = 0; i < 4; i++) {
			await s.turn();
			await pass(s.pc, 2 * MINUTE);
		}
		let named: string | undefined;
		s.pc.model = (call) => {
			named = /\[(n\d+)\] decision: "Use port 3000/.exec(call.prompt)?.[1];
			return decided(newer, named ? [named] : [])();
		};
		await s.turn([typed(s.pc, newer), say(s.pc, "Done.")]);
		await pass(s.pc, 2 * MINUTE);
		expect(named).toBe("n16");
		expect(notes(s.neod).at(-1)).toMatchObject({
			quote: newer,
			replaces: [notes(s.neod)[0]?.id],
		});
	});

	it("names no decision that neod's last answer no longer holds", async () => {
		const older = "Use port 3000 for the server.";
		const s = await session();
		s.neod.form = {
			text: "",
			notes: 0,
			decisions: 1,
			said: [{ at: 1, quote: older, number: 1, note: crypto.randomUUID() }],
			facts: [],
			own: [],
		};
		const later = claudeCode(s.pc, s.neod, undefined, OTHER);
		await later.start();
		await later.prompt("go on");
		// deleted in neod and, with it, everything the answer had to say of notes
		s.neod.form = undefined;
		await later.compact();
		const asked = noteCalls(s.pc).length;
		s.pc.model = decided("Use port 4100 for the server.");
		await later.turnStart();
		write(
			s.pc,
			[
				typed(s.pc, "Use port 4100 for the server.", { sessionId: OTHER }),
				say(s.pc, "Done.", { sessionId: OTHER }),
			],
			`${DIR}/${OTHER}.jsonl`,
		);
		await later.turn();
		await pass(s.pc, 2 * MINUTE);
		expect(noteCalls(s.pc)[asked]?.prompt).toContain("4100");
		expect(earlier(noteCalls(s.pc)[asked])).toBe("");
	});

	it("names an earlier session's decision, as neod told it, and takes its place", async () => {
		const older = "Use port 3000 for the server.";
		const newer = "Use port 4100 for the server.";
		const s = await session();
		s.pc.model = decided(older);
		await s.turn([typed(s.pc, older), say(s.pc, "Done.")]);
		await pass(s.pc, 2 * MINUTE);
		const [first] = notes(s.neod);
		expect(first?.quote).toBe(older);
		// what neod tells from now on; a decision of another computer comes without an id
		s.neod.form = {
			text: "",
			notes: 0,
			decisions: 2,
			said: [
				{ at: first?.at ?? 0, quote: older, number: 1, note: first?.id },
				{ at: 1, quote: "Never a CSS framework here.", number: 2 },
			],
			facts: [],
			own: [],
		};
		s.pc.now += MINUTE;
		// a session later, on the same computer
		const later = claudeCode(s.pc, s.neod, undefined, OTHER);
		await later.start();
		await later.prompt("go on");
		// the start asks for the text too
		expect(briefs(s).at(-1)).toBeUndefined();
		const asked = noteCalls(s.pc).length;
		s.pc.model = decided(newer, ["n1"]);
		await later.turnStart();
		write(
			s.pc,
			[
				typed(s.pc, newer, { sessionId: OTHER }),
				say(s.pc, "Done.", { sessionId: OTHER }),
			],
			`${DIR}/${OTHER}.jsonl`,
		);
		await later.turn();
		await pass(s.pc, 2 * MINUTE);
		expect(earlier(noteCalls(s.pc)[asked])).toBe(`[n1] decision: "${older}"`);
		expect(notes(s.neod).at(-1)).toMatchObject({
			quote: newer,
			replaces: [first?.id],
		});
	});

	it("takes three at most, and only names it was given", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: "One" },
			2: { title: "Two" },
			3: { title: "Three" },
			4: { title: "Four" },
			5: {
				title: "Five",
				replaces: ["n9", "x", 5, "n1", "[n1]", "n2", "n3", "n4"],
			},
		});
		for (let number = 1; number <= 5; number++) await turn(s, number);
		await pass(s.pc, MINUTE);
		const sent = notes(s.neod);
		expect(sent.at(-1)?.replaces).toEqual(
			sent.slice(0, 3).map((note) => note.id),
		);
	});

	it("leaves a decision in the developer's words where the newer note has none of them", async () => {
		const s = await session();
		const wish = "Never a CSS framework in this project.";
		let call = 0;
		s.pc.model = () => {
			const said = [
				{ kind: "decision", title: "No CSS framework", quote: wish },
				{
					kind: "change",
					title: "A CSS framework is used now",
					replaces: ["n1"],
				},
				{ kind: "change", title: "The list is styled" },
			][call++];
			return answered({
				notes: said ? [{ ...said, text: `${said.title}.` }] : [],
				session: { asked: "Style it", done: "", learned: "", next: "" },
			});
		};
		s.claude.turnStart();
		write(s.pc, work(s.pc, `${wish} ${LONG}`));
		await s.claude.turn();
		await turn(s, 2);
		await turn(s, 3);
		await pass(s.pc, MINUTE);
		expect(earlier(noteCalls(s.pc)[2])).toContain("No CSS framework");
		await s.claude.compact({ trigger: "manual" });
		expect(appended(s.pc)).toContain(`- "${wish}"`);
	});

	it("is left out of what the next call and a compaction are given", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: OLD },
			2: { title: NEW, replaces: ["n1"] },
			3: { title: "Added a health check" },
		});
		await turn(s, 1);
		await turn(s, 2);
		await turn(s, 3);
		expect(earlier(noteCalls(s.pc)[2])).toContain(NEW);
		expect(earlier(noteCalls(s.pc)[2])).not.toContain(OLD);
		await pass(s.pc, MINUTE);
		await s.claude.compact({ trigger: "manual" });
		expect(appended(s.pc)).toContain(NEW);
		expect(appended(s.pc)).not.toContain(OLD);
	});

	it("hides nothing where the new note's own title is not told", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: OLD },
			2: { title: "Delete the old server on port 3000", replaces: ["n1"] },
		});
		await turn(s, 1);
		await turn(s, 2);
		await pass(s.pc, MINUTE);
		await s.claude.compact({ trigger: "manual" });
		expect(appended(s.pc)).toContain(OLD);
		expect(appended(s.pc)).not.toContain("Delete the old server");
	});

	it("tells a neod that does not take it nothing of it", async () => {
		const s = await session({
			neod: (neod) => {
				neod.noteFields = undefined;
			},
		});
		s.pc.model = model({
			1: { title: OLD },
			2: { title: NEW, replaces: ["n1"] },
			3: { title: "Added a health check" },
		});
		await turn(s, 1);
		await turn(s, 2);
		await turn(s, 3);
		await pass(s.pc, MINUTE);
		expect(notes(s.neod)).toHaveLength(3);
		expect(notes(s.neod).filter((note) => "replaces" in note)).toEqual([]);
		expect(earlier(noteCalls(s.pc)[2])).not.toContain(OLD);
	});

	it("is never the note of a helper agent", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: OLD },
			2: { title: "Read the schema", replaces: ["n1"] },
			3: { title: "Added a health check" },
		});
		await turn(s, 1);
		await s.claude.turnStart();
		write(
			s.pc,
			[
				...ran(s.pc, "cat schema.sql", "create table plant (name text); "),
				...edited(s.pc, "src/list.ts", "const b = 2 ".repeat(40)),
				say(s.pc, "TURN2 Read it."),
			].map((r) => ({ ...r, isSidechain: true, agentId: "a1" })),
			`${DIR}/${SESSION}/subagents/agent-a1.jsonl`,
		);
		await s.claude.turn();
		await s.claude.agent("a1");
		await pass(s.pc, MINUTE);
		const agent = notes(s.neod).find((note) => note.agent === "a1");
		expect(agent?.title).toBe("Read the schema");
		expect(agent?.replaces).toBeUndefined();
		await turn(s, 3);
		expect(earlier(noteCalls(s.pc).at(-1))).toContain(OLD);
	});
});

describe("five turns of 20 seconds, a value changed in the second", () => {
	let h: StorageHarness;
	beforeEach(async () => {
		h = await makeStorage();
	});
	afterEach(async () => {
		await h.cleanup();
	});

	/** What neod would tell a new session of what arrived there. */
	function told(s: Session): string {
		h.now.value = s.pc.now;
		h.db
			.insert(memoryProject)
			.values({ id: "p1", name: "garden-planner", createdAt: 1 })
			.run();
		h.db
			.insert(memoryDevice)
			.values({
				id: "d1",
				name: "laptop",
				platform: "linux",
				tokenId: "t1",
				createdAt: 1,
			})
			.run();
		h.db
			.insert(memorySession)
			.values({
				id: "s1",
				projectId: "p1",
				deviceId: "d1",
				externalId: SESSION,
				startedAt: 1,
				lastAt: 1,
				rows: 3,
			})
			.run();
		const store = createRunningNotes({
			db: h.db,
			keys: createNoteKeys(h.secrets),
			clock: h.clock,
			record: () => true,
			deleted: createDecisionLog(`${h.dir}/decisions`),
		});
		for (const request of s.neod.noted)
			store.add(
				{ id: "s1", projectId: "p1", deviceId: "d1" },
				// the rows these name are not here: without them, as the route does with rows it does not hold
				(request.notes ?? []).map(({ first, last, ...note }) => note),
				request.summary,
				"computer",
			);
		return toldNotes(
			store.recent("p1", () => true),
			{ id: "p1", name: "garden-planner" },
			"tag",
			() => "laptop",
			10_000,
		);
	}

	it("a note for each, the state holds the new value, and nothing told gives the old one", async () => {
		const s = await session();
		s.pc.model = model({
			1: { title: OLD, done: `${OLD}.` },
			2: { title: NEW, replaces: ["n1"], done: `${NEW}.` },
			3: { title: "Added a health check", done: `${NEW}.` },
			4: { title: "Paged the list of plants", done: `${NEW}.` },
			5: { title: "Wrote the tests of the list", done: `${NEW}.` },
		});
		for (let number = 1; number <= 5; number++) await turn(s, number);
		await pass(s.pc, MINUTE);

		const sent = notes(s.neod);
		expect(sent.map((note) => note.title)).toEqual([
			OLD,
			NEW,
			"Added a health check",
			"Paged the list of plants",
			"Wrote the tests of the list",
		]);
		expect(sent[1]?.replaces).toEqual([sent[0]?.id]);
		expect(summaries(s.neod).at(-1)?.done).toBe(`${NEW}.`);

		await s.claude.compact({ trigger: "manual" });
		expect(appended(s.pc)).toContain(NEW);
		expect(appended(s.pc)).not.toContain("3000");

		const next = told(s);
		expect(next).toContain(NEW);
		expect(next).toContain("Added a health check");
		expect(next).not.toContain("3000");
	});
});
