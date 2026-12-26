// Which process notes a session and how far it has: no turn noted twice and no row lost, when a transcript is written anew or
// a session is open a second time. And what a computer says again of the No and "Only facts" it remembers. Made-up values only.

import { describe, expect, it } from "vitest";
import {
	answered,
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	failedWith,
	HOME,
	type ModelCall,
	Neod,
	OPTIONS,
	pass,
	write as put,
	ROOT,
	SESSION,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;
const BILLING = `${HOME}/work/billing`;
const BILLING_DIR = `${HOME}/.claude/projects/-home-user-work-billing`;
const OTHER = "44444444-4444-4444-8444-444444444444";
const MINUTE = 60_000;
const PAUSE = 5 * MINUTE;
const LONG = "Page the list of plants, twenty at a time, newest first. ".repeat(
	8,
);

let serial = 0;
const uuid = () =>
	`cccccccc-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
const row = (pc: Computer, type: string, extra: object = {}) => ({
	type,
	uuid: uuid(),
	timestamp: new Date(pc.now).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const typed = (pc: Computer, text: string, extra: object = {}) =>
	row(pc, "user", {
		origin: { kind: "human" },
		promptSource: "typed",
		message: { role: "user", content: text },
		...extra,
	});
const say = (pc: Computer, text: string, extra: object = {}) =>
	row(pc, "assistant", {
		message: {
			id: `msg_${uuid()}`,
			role: "assistant",
			content: [{ type: "text", text }],
		},
		...extra,
	});
function ran(pc: Computer, extra: object = {}) {
	const id = `toolu_${uuid()}`;
	return [
		row(pc, "assistant", {
			message: {
				id: `msg_${uuid()}`,
				role: "assistant",
				content: [
					{ type: "tool_use", id, name: "Bash", input: { command: "ls" } },
				],
			},
			...extra,
		}),
		row(pc, "user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
			},
			toolUseResult: { stdout: "ok", stderr: "" },
			...extra,
		}),
	];
}
/** A turn that did something, told apart by `mark`. */
const work = (pc: Computer, mark: string, extra: object = {}) => [
	typed(pc, `${mark} ${LONG}`, extra),
	...ran(pc, extra),
	say(pc, `${mark} done. ${LONG}`, extra),
];
const write = (pc: Computer, rows: object[]) =>
	append(pc, CURRENT, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));

const SEEN = { asked: "Asked.", done: "Seen.", learned: "", next: "" };
const echoes = (state: typeof SEEN) => (call: ModelCall) =>
	answered(
		"notes" in call.schema.properties
			? {
					notes: [
						{
							kind: "found",
							title: "Seen",
							text: [...new Set(call.prompt.match(/[A-Z]+_MARK\d/g))].join(" "),
							files: [],
						},
					],
					session: state,
				}
			: SEEN,
	);
/** A model whose note names the marks of what it was given. */
const echo = echoes(SEEN);
/** The same with no state: the session is summed up later, by a call of its own. */
const stateless = echoes({ asked: "", done: "", learned: "", next: "" });
const noteTexts = (neod: Neod) =>
	neod.noted.flatMap((r) => r.notes ?? []).map((n) => n.text);
/** In how many notes each mark is. */
const times = (neod: Neod, ...marks: string[]) =>
	marks.map((mark) => noteTexts(neod).filter((t) => t.includes(mark)).length);

async function open(answer = "Yes") {
	const pc = computer();
	pc.replies = [answer, "No, only from now on"];
	const neod = new Neod();
	neod.notes = true;
	neod.drawing = true;
	pc.model = echo;
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn("answer");
	await pass(pc, 2 * MINUTE);
	const turn = async (rows: object[], by = claude) => {
		await by.turnStart();
		write(pc, rows);
		await by.turn("answer");
		await pass(pc, 2 * MINUTE);
	};
	/** The same session, open a second time. */
	const second = async () => {
		const other = claudeCode(pc, neod);
		await other.start();
		await other.turn("answer");
		await pass(pc, 2 * MINUTE);
		return other;
	};
	return { pc, neod, claude, turn, second };
}

describe("a transcript written anew", () => {
	it("shorter: each turn is noted once", async () => {
		const s = await open();
		await s.turn(work(s.pc, "A_MARK1"));
		await s.turn(work(s.pc, "A_MARK2"));
		s.pc.files.delete(CURRENT);
		await s.turn(work(s.pc, "A_MARK3"));
		await s.turn(work(s.pc, "A_MARK4"));
		expect(times(s.neod, "A_MARK1", "A_MARK2", "A_MARK3", "A_MARK4")).toEqual([
			1, 1, 1, 1,
		]);
	});

	it("longer than before: no row of it is lost", async () => {
		const s = await open();
		await s.turn(work(s.pc, "B_MARK1"));
		s.pc.files.delete(CURRENT);
		await s.turn([
			...work(s.pc, "B_MARK2"),
			...work(s.pc, "B_MARK3"),
			...work(s.pc, "B_MARK4"),
		]);
		await s.turn(work(s.pc, "B_MARK5"));
		expect(
			times(s.neod, "B_MARK1", "B_MARK2", "B_MARK3", "B_MARK4", "B_MARK5"),
		).toEqual([1, 1, 1, 1, 1]);
	});

	it("with the rows it had: what was noted is not noted again", async () => {
		const s = await open();
		const first = work(s.pc, "C_MARK1");
		await s.turn(first);
		s.pc.files.delete(CURRENT);
		// the same rows after a line that was not there
		await s.turn([
			say(s.pc, "A line put in front."),
			...first,
			...work(s.pc, "C_MARK2"),
		]);
		expect(times(s.neod, "C_MARK1", "C_MARK2")).toEqual([1, 1]);
	});
});

describe("a session open twice", () => {
	it("is noted by one process: each turn once", async () => {
		const s = await open();
		const other = await s.second();
		await s.turn(work(s.pc, "D_MARK1"));
		await s.turn(work(s.pc, "D_MARK2"), other);
		await s.turn(work(s.pc, "D_MARK3"));
		await s.turn(work(s.pc, "D_MARK4"), other);
		await s.turn(work(s.pc, "D_MARK5"));
		expect(
			times(s.neod, "D_MARK1", "D_MARK2", "D_MARK3", "D_MARK4", "D_MARK5"),
		).toEqual([1, 1, 1, 1, 1]);
	});

	it("is noted once also while the model of the first one still writes", async () => {
		const s = await open();
		const other = await s.second();
		const waiting: (() => void)[] = [];
		s.pc.model = (call) =>
			new Promise((resolve) => {
				waiting.push(() => resolve(echo(call)));
			});
		await s.claude.turnStart();
		await other.turnStart();
		write(s.pc, work(s.pc, "H_MARK1"));
		const ends = [s.claude.turn("answer"), other.turn("answer")];
		await pass(s.pc, 3 * MINUTE);
		for (const answer of waiting.splice(0)) answer();
		await Promise.all(ends);
		await pass(s.pc, 3 * MINUTE);
		for (const answer of waiting.splice(0)) answer();
		await pass(s.pc, MINUTE);
		expect(times(s.neod, "H_MARK1")).toEqual([1]);
	});

	it("is taken over when that process is gone: what it did not note is noted, the rest not again", async () => {
		const s = await open();
		await s.turn(work(s.pc, "E_MARK1"));
		s.pc.model = () => failedWith(null);
		await s.turn(work(s.pc, "E_MARK2"));
		// gone without a word: nothing of it runs any more
		s.pc.timers = [];
		s.pc.model = echo;
		s.pc.now += 6 * MINUTE;
		const other = await s.second();
		await s.turn(work(s.pc, "E_MARK3"), other);
		expect(times(s.neod, "E_MARK1", "E_MARK2", "E_MARK3")).toEqual([1, 1, 1]);
	});

	it("is taken over soon after that process is gone", async () => {
		const s = await open();
		await s.turn(work(s.pc, "J_MARK1"));
		s.pc.model = () => failedWith(null);
		await s.turn(work(s.pc, "J_MARK2"));
		s.pc.timers = [];
		s.pc.model = echo;
		// four minutes after it last noted: its claim has lapsed
		const other = await s.second();
		await s.turn(work(s.pc, "J_MARK3"), other);
		expect(times(s.neod, "J_MARK1", "J_MARK2", "J_MARK3")).toEqual([1, 1, 1]);
	});

	it("is held for as long as its process writes a note", async () => {
		const s = await open();
		const waiting: (() => void)[] = [];
		s.pc.model = (call) =>
			new Promise((resolve) => {
				waiting.push(() => resolve(echo(call)));
			});
		await s.claude.turnStart();
		write(s.pc, work(s.pc, "K_MARK1"));
		const ends = s.claude.turn("answer");
		await pass(s.pc, 10 * MINUTE);
		expect(waiting).not.toEqual([]);
		const claim = JSON.parse(
			s.pc.store.get(`noter:${SESSION}`)?.value ?? "{}",
		) as { until: number };
		expect(claim.until).toBeGreaterThan(s.pc.now);
		for (const answer of waiting.splice(0)) answer();
		await ends;
		await pass(s.pc, MINUTE);
		// done: nothing renews it, and another process may have it soon
		const left = JSON.parse(
			s.pc.store.get(`noter:${SESSION}`)?.value ?? "{}",
		) as { until: number };
		await pass(s.pc, 5 * MINUTE);
		expect(
			JSON.parse(s.pc.store.get(`noter:${SESSION}`)?.value ?? "{}"),
		).toMatchObject({ until: left.until });
	});

	it("is taken over at once when that process ends", async () => {
		const s = await open();
		s.pc.model = () => failedWith(null);
		await s.turn(work(s.pc, "F_MARK1"));
		s.pc.model = echo;
		const other = await s.second();
		await s.claude.end();
		await s.turn(work(s.pc, "F_MARK2"), other);
		expect(times(s.neod, "F_MARK1", "F_MARK2")).toEqual([1, 1]);
	});
});

describe("what is kept in the store per session", () => {
	/** A later session of the same folder, with a transcript of its own. */
	async function another(s: Awaited<ReturnType<typeof open>>) {
		const claude = claudeCode(s.pc, s.neod, OPTIONS, OTHER);
		put(s.pc, `${DIR}/${OTHER}.jsonl`, "");
		await claude.start();
		await claude.turn("answer");
		await pass(s.pc, 2 * MINUTE);
	}
	const of = (s: Awaited<ReturnType<typeof open>>, session: string) =>
		[...s.pc.store.keys()]
			.filter((key) => /^(noter|noted|skips):/.test(key))
			.filter((key) => key.endsWith(`:${session}`))
			.map((key) => key.split(":")[0])
			.sort();

	it("stays while its transcript is there, and goes with it", async () => {
		const s = await open();
		await s.turn(work(s.pc, "I_MARK1"));
		// a turn without an answer: it is kept as passed over
		await s.claude.turnStart();
		write(s.pc, work(s.pc, "I_MARK2"));
		await s.claude.turn("error");
		await pass(s.pc, 2 * MINUTE);
		await s.claude.end();
		s.pc.timers = [];
		const kept = ["noted", "noter", "skips"];
		expect(of(s, SESSION)).toEqual(kept);
		await another(s);
		expect(of(s, SESSION)).toEqual(kept);
		s.pc.timers = [];
		s.pc.files.delete(CURRENT);
		await another(s);
		expect(of(s, SESSION)).toEqual([]);
		expect(of(s, OTHER)).toContain("noter");
	});
});

describe("a summary whose call another session has", () => {
	it("is asked about in neod only once it can be written, not at every retry", async () => {
		const s = await open();
		s.pc.model = stateless;
		await s.turn(work(s.pc, "L_MARK1"));
		await pass(s.pc, 150_000);
		const [localId] = [...s.neod.answers.keys()];
		const taken = () =>
			s.pc.store.set(`note-calls:${localId}`, {
				value: JSON.stringify({ busy: s.pc.now + 45_000 }),
				version: 1_000,
			});
		const asked = () => s.neod.paths().filter((p) => p === "summary").length;
		const before = asked();
		// another session makes call after call, five minutes long
		for (let at = 0; at < 8; at++) {
			taken();
			await pass(s.pc, 40_000);
		}
		taken();
		expect(asked()).toBe(before);
		await pass(s.pc, 2 * MINUTE);
		expect(asked()).toBe(before + 1);
		expect(s.neod.noted.some((r) => r.summary)).toBe(true);
	});
});

/** A session opened in garden-planner on a computer that also knows the project billing, both answered Yes. */
async function twoProjects() {
	const pc = computer();
	const neod = new Neod();
	neod.notes = true;
	neod.drawing = true;
	pc.model = echo;
	put(pc, `${ROOT}/.git/HEAD`, "x");
	put(pc, `${BILLING}/.git/HEAD`, "x");
	put(pc, `${BILLING}/.env`, "API_TOKEN=billingsecretvalue1234567890\n");
	put(pc, `${ROOT}/.env`, "API_TOKEN=gardensecretvalue0987654321\n");
	const start = async (root: string, dir: string, id: string) => {
		pc.root = root;
		pc.dir = dir;
		pc.repo = { root, remote: null };
		pc.replies = ["Yes", "No, only from now on"];
		const claude = claudeCode(pc, neod, undefined, id);
		await claude.start();
		await claude.turn("answer");
		await pass(pc, 2 * MINUTE);
		return claude;
	};
	await (await start(BILLING, BILLING_DIR, OTHER)).end();
	pc.timers = [];
	pc.now += MINUTE;
	const claude = await start(ROOT, DIR, SESSION);
	const localId = (name: string) =>
		neod.sent
			.filter((s) => s.url.endsWith("/hello"))
			.flatMap((s) => JSON.parse(s.body).folders)
			.find((f: { name: string }) => f.name === name)?.localId as string;
	neod.ids.set(localId("billing"), "p-billing");
	/** A turn that did something in garden-planner and then something in billing. */
	const turn = async () => {
		await claude.turnStart();
		write(pc, [
			...work(pc, "HERE_MARK1"),
			...work(pc, "THERE_MARK1", { cwd: BILLING }),
		]);
		await claude.turn("answer");
	};
	const summarised = () =>
		neod.noted.filter((r) => r.summary).map((r) => r.localId);
	return { pc, neod, claude, turn, localId, summarised };
}

describe("what cannot be written now", () => {
	it("keeps nobody waiting: the other project is summarised", async () => {
		const s = await twoProjects();
		s.pc.model = stateless;
		await s.turn();
		await pass(s.pc, 2 * MINUTE);
		expect(noteTexts(s.neod).join()).toContain("THERE_MARK1");
		// the one that is summarised first: of the newest notes, else the first stored
		const [first] = [...s.pc.store]
			.filter(([key]) => key.startsWith("n:"))
			.map(
				([, held]) => JSON.parse(held.value) as { localId: string; at: number },
			)
			.sort((a, b) => b.at - a.at);
		// now nothing of its project may go: a file of secrets there cannot be read
		const [blocked, open] =
			first?.localId === s.localId("billing")
				? [BILLING, "garden-planner"]
				: [ROOT, "billing"];
		s.pc.unreadable.add(`${blocked}/.env`);
		await pass(s.pc, 4 * PAUSE);
		expect(s.summarised()).toEqual([s.localId(open)]);
	});
});

describe("notes after a compaction", () => {
	it("are not given back for a folder set to Only facts in neod, heard or not", async () => {
		const s = await twoProjects();
		await s.turn();
		await pass(s.pc, 4 * PAUSE);
		const appended = () =>
			(s.pc.appended.at(-1)?.message.content ?? []).map((c) => c.text).join("");
		await s.claude.compact();
		expect(appended()).toContain("THERE_MARK1");
		const project = s.neod.project(s.localId("billing"));
		project.answer = "facts";
		project.revision++;
		await s.claude.compact();
		expect(appended()).toContain("HERE_MARK1");
		expect(appended()).not.toContain("THERE_MARK1");
	});
});

describe("the No and Only facts a computer remembers", () => {
	const hellos = (neod: Neod, from = 0) =>
		neod.sent
			.slice(from)
			.filter((s) => s.url.endsWith("/hello"))
			.map(
				(s) =>
					JSON.parse(s.body) as {
						folders: { localId: string }[];
						holds?: {
							localId: string;
							answer: string;
							revision: number;
							age: number;
						}[];
					},
			);

	async function answeredNo() {
		const pc = computer();
		pc.replies = ["No"];
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		await claude.start();
		await claude.turn("answer");
		await pass(pc, 2 * MINUTE);
		const [localId] = [...neod.answers.keys()];
		return { pc, neod, localId: localId as string };
	}

	/** Another session of the same folder, connected with `token`. */
	async function session(pc: Computer, neod: Neod, token: string) {
		const claude = claudeCode(pc, neod, { ...OPTIONS, memory_token: token });
		await claude.start();
		await claude.turn("answer");
		await pass(pc, 2 * MINUTE);
	}

	it("are said again by a new connection, by the folder's random id alone, and once", async () => {
		const { pc, neod, localId } = await answeredNo();
		pc.now += 60 * MINUTE;
		let from = neod.sent.length;
		await session(pc, neod, OPTIONS.memory_token);
		// the same connection: a silent folder is named no more
		expect(hellos(neod, from).flatMap((h) => h.holds ?? [])).toEqual([]);
		from = neod.sent.length;
		await session(pc, neod, "neo_second_token_0123456789");
		const said = hellos(neod, from).filter((h) => h.holds);
		expect(said).toHaveLength(1);
		expect(said[0]?.folders).toEqual([]);
		expect(said[0]?.holds).toEqual([
			{ localId, answer: "no", revision: 1, age: expect.any(Number) },
		]);
		expect(said[0]?.holds?.[0]?.age).toBeGreaterThan(60 * MINUTE);
		expect(neod.refused).toEqual([]);
	});

	it("are dropped by a Yes", async () => {
		const { pc, neod, localId } = await answeredNo();
		const project = neod.project(localId);
		project.answer = "yes";
		project.older = null;
		project.revision++;
		await session(pc, neod, OPTIONS.memory_token);
		const from = neod.sent.length;
		await session(pc, neod, "neo_second_token_0123456789");
		expect(hellos(neod, from).length).toBeGreaterThan(0);
		expect(hellos(neod, from).flatMap((h) => h.holds ?? [])).toEqual([]);
	});

	it("go with the folder's name while it is one that sends", async () => {
		const s = await open("Only facts, no full conversation");
		const from = s.neod.sent.length;
		await s.turn(work(s.pc, "G_MARK1"));
		const said = hellos(s.neod, from).flatMap((h) => h.holds ?? []);
		expect(said.length).toBeGreaterThan(0);
		expect(new Set(said.map((h) => h.answer))).toEqual(new Set(["facts"]));
	});
});
