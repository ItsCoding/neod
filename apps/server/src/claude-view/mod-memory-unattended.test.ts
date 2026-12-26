// A session nobody sits at (`claude -p`, the SDK): its first prompt follows at once, so what neod says for the folder is
// heard while the session starts. It gets what a Yes tells and the tools that read; nothing is asked, noted or written by
// a model. Made-up projects and conversations only.
import { describe, expect, it } from "vitest";
import { fencedMemory } from "./mod/hooks/memory/memory-fence.js";
import {
	type Computer,
	claudeCode,
	computer,
	given,
	HOME,
	Neod,
	pass,
	write as put,
	ROOT,
	settle,
} from "./mod-memory-harness.js";
import { MINUTE, work, write } from "./mod-memory-session.js";

const FACTS = fencedMemory("t-1", ["p-garden"], ["- the hose is green"]);
const READING = [
	"memory_search",
	"memory_read",
	"memory_project",
	"memory_timeline",
];

/** A held answer of neod, and what lets it go. */
function held() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

/** A session without a person, on a computer where `answer` was given before; null: the folder is new. */
async function unattended(
	answer: string | null = "Yes",
	set?: (pc: Computer) => void,
) {
	const neod = new Neod();
	neod.drawing = true;
	neod.summary = FACTS;
	const pc = computer();
	if (answer !== null) {
		// a session with a person, on the same computer, before
		pc.replies = [answer, "No, only from now on"];
		await claudeCode(pc, neod).start();
		await pass(pc, 2 * MINUTE);
		pc.now += MINUTE;
		for (const list of [pc.asked, pc.logs, pc.toasts, pc.appended, pc.timers])
			list.length = 0;
		pc.tools = [];
	}
	pc.interactive = false;
	set?.(pc);
	const claude = claudeCode(pc, neod);
	const sent = neod.sent.length;
	let started = false;
	/** Starts the session; `started` says whether the start has returned. */
	const start = () =>
		claude.start().then(() => {
			started = true;
		});
	return {
		pc,
		neod,
		claude,
		start,
		started: () => started,
		/** What left the computer in this session. */
		since: () => neod.paths().slice(sent),
	};
}

const promptOf = (claude: ReturnType<typeof claudeCode>) => {
	const out: { done?: { text: string; context?: string[] } } = {};
	const promise = claude.prompt("List the beds.", "sdk").then((result) => {
		out.done = result;
	});
	return { out, promise };
};

describe("a session without a person, in a folder answered Yes", () => {
	it("starts when neod has answered: the text is there and the tools that read are listed", async () => {
		const gate = held();
		const s = await unattended();
		s.neod.helloHeld = gate.promise;
		const starting = s.start();
		await pass(s.pc, 500);
		await settle();
		expect(s.started()).toBe(false);
		gate.release();
		await starting;
		expect(s.pc.tools).toEqual(READING);
		const prompt = await s.claude.prompt("List the beds.", "sdk");
		expect(given(s.pc)).toEqual([FACTS]);
		expect(prompt.context).toBeUndefined();
		expect(s.pc.tools).toEqual(READING);
		expect(s.pc.asked).toEqual([]);
		expect(s.pc.logs).toEqual([]);
		expect(s.pc.toasts).toEqual([]);
	});

	it("reads with the tools", async () => {
		const s = await unattended();
		await s.start();
		await s.claude.prompt("List the beds.", "sdk");
		await s.claude.tool("memory_search", { query: "hose" });
		expect(s.since()).toContain("mcp");
	});

	it("asks no model and writes no note", async () => {
		const s = await unattended("Yes");
		s.neod.notes = true;
		await s.start();
		await s.claude.prompt("List the beds.", "sdk");
		await s.claude.turnStart();
		write(s.pc, work(s.pc));
		await s.claude.turn();
		await pass(s.pc, 10 * MINUTE);
		await s.claude.compact();
		expect(s.pc.modelCalls).toEqual([]);
		expect(s.neod.noted).toEqual([]);
		expect(s.pc.asked).toEqual([]);
	});

	it("goes on without memory after 2,000 ms, and gives no text later", async () => {
		const gate = held();
		const s = await unattended();
		s.neod.helloHeld = gate.promise;
		const starting = s.start();
		await pass(s.pc, 1_999);
		await settle();
		expect(s.started()).toBe(false);
		await pass(s.pc, 1);
		await starting;
		const prompt = await s.claude.prompt("List the beds.", "sdk");
		expect(prompt.context).toBeUndefined();
		gate.release();
		await settle();
		const later = await s.claude.prompt("And the hoses?", "sdk");
		expect(later.context).toBeUndefined();
		expect(given(s.pc)).toEqual([]);
	});

	it("gives at the first prompt what neod has answered since the start gave up", async () => {
		const gate = held();
		const s = await unattended();
		s.neod.helloHeld = gate.promise;
		const starting = s.start();
		await pass(s.pc, 2_000);
		await starting;
		gate.release();
		await settle();
		// a few minutes later, say
		await pass(s.pc, 4 * MINUTE);
		const prompt = await s.claude.prompt("List the beds.", "sdk");
		expect(prompt.context).toBeUndefined();
		expect(given(s.pc)).toEqual([FACTS]);
	});

	it("gives nothing that neod answered long before the first prompt", async () => {
		const gate = held();
		const s = await unattended();
		s.neod.helloHeld = gate.promise;
		const starting = s.start();
		await pass(s.pc, 2_000);
		await starting;
		gate.release();
		await settle();
		// what it named may have been deleted since
		await pass(s.pc, 30 * MINUTE);
		await s.claude.prompt("List the beds.", "sdk");
		expect(given(s.pc)).toEqual([]);
	});

	it("waits 2,000 ms in all, at the start and at the first prompt together", async () => {
		const hello = held();
		const summary = held();
		const s = await unattended();
		s.neod.helloHeld = hello.promise;
		s.neod.slow = summary.promise;
		const starting = s.start();
		await pass(s.pc, 1_500);
		hello.release();
		await starting;
		const prompt = promptOf(s.claude);
		await pass(s.pc, 499);
		expect(prompt.out.done).toBeUndefined();
		await pass(s.pc, 1);
		await prompt.promise;
		expect(prompt.out.done?.context).toBeUndefined();
		summary.release();
		await settle();
		expect(given(s.pc)).toEqual([]);
	});

	it("looks again while Claude Code has not said which data rules apply", async () => {
		const s = await unattended("Yes", (pc) => {
			pc.dataRules = undefined;
		});
		const starting = s.start();
		await pass(s.pc, 300);
		expect(s.since()).toEqual([]);
		s.pc.dataRules = [];
		await pass(s.pc, 100);
		await starting;
		await s.claude.prompt("List the beds.", "sdk");
		expect(given(s.pc)).toEqual([FACTS]);
	});

	it("sends nothing where Claude Code never says it", async () => {
		const s = await unattended("Yes", (pc) => {
			pc.dataRules = undefined;
		});
		const starting = s.start();
		await pass(s.pc, 2_000);
		await starting;
		const prompt = await s.claude.prompt("List the beds.", "sdk");
		expect(prompt.context).toBeUndefined();
		expect(s.since()).toEqual([]);
		expect(s.pc.tools).toEqual([]);
		expect(s.pc.appended).toEqual([]);
	});
});

const ALL = [
	...READING,
	"memory_remember",
	"agent_files_list",
	"agent_files_read",
	"agent_files_write",
	"agent_files_delete",
].sort();

// the start returns at once where nothing could be given by waiting
describe("a start that does not wait", () => {
	it.each([
		["a folder never seen", null],
		["a folder answered No", "No"],
		["a folder answered Only facts", "Only facts, no full conversation"],
	] as [string, string | null][])("for %s", async (_why, answer) => {
		const gate = held();
		const s = await unattended(answer, (pc) => {
			pc.dataRules = undefined;
		});
		s.neod.helloHeld = gate.promise;
		await s.start();
		await settle();
		expect(s.started()).toBe(true);
		gate.release();
	});

	it.each([
		[
			"an organisation's data rules",
			(pc: Computer) => {
				pc.dataRules = ["hipaa"];
			},
		],
		[
			"certificates that are not checked",
			(pc: Computer) => {
				pc.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
			},
		],
	] as [string, (pc: Computer) => void][])("under %s", async (_why, set) => {
		const s = await unattended("Yes", set);
		await s.start();
		await settle();
		expect(s.started()).toBe(true);
		expect(s.since()).toEqual([]);
	});
});

// the desktop app, say: nobody is at a prompt of a terminal, and yet an app draws the session
describe("a session an app is attached to", () => {
	it.each(["Yes", "Only facts, no full conversation"])(
		"keeps the tools and the text, answered %s",
		async (answer) => {
			const gate = held();
			const s = await unattended(answer, (pc) => {
				pc.surfaces = ["desktop"];
			});
			s.neod.helloHeld = gate.promise;
			// it is not held at its start
			await s.start();
			gate.release();
			await settle();
			await s.claude.prompt("List the beds.", "sdk");
			expect([...s.pc.tools].sort()).toEqual(ALL);
			expect(given(s.pc)).toEqual([FACTS]);
			expect(s.pc.asked).toEqual([]);
			expect(s.pc.modelCalls).toEqual([]);
		},
	);

	it.each(["Yes", "Only facts, no full conversation"])(
		"gets them at the first prompt where the app joins after the start, answered %s",
		async (answer) => {
			const s = await unattended(answer);
			await s.start();
			s.pc.surfaces = ["vscode"];
			await s.claude.prompt("List the beds.", "sdk");
			expect([...s.pc.tools].sort()).toEqual(ALL);
			expect(given(s.pc)).toEqual([FACTS]);
		},
	);

	it("reads a project with Only facts with the tools", async () => {
		const s = await unattended("Only facts, no full conversation", (pc) => {
			pc.surfaces = ["desktop"];
		});
		await s.start();
		await s.claude.prompt("List the beds.", "sdk");
		await s.claude.tool("memory_search", { query: "hose" });
		expect(s.since()).toContain("mcp");
	});

	it("records nothing and asks nothing in a folder that is new", async () => {
		const s = await unattended(null, (pc) => {
			pc.surfaces = ["desktop"];
		});
		await s.start();
		await s.claude.prompt("List the beds.", "sdk");
		expect(s.pc.tools).toEqual([]);
		expect(s.pc.asked).toEqual([]);
		expect(s.pc.store.get("projects")?.value ?? "{}").toBe("{}");
	});
});

describe("a session without a person, in a folder without a Yes", () => {
	it.each([
		["answered Only facts", "Only facts, no full conversation"],
		["answered No", "No"],
		["put off", "Ask later"],
		["never seen", null],
	] as [string, string | null][])(
		"gets nothing and says nothing: %s",
		async (_why, answer) => {
			const s = await unattended(answer);
			const before = s.pc.store.get("projects")?.value;
			await s.start();
			const prompt = await s.claude.prompt("List the beds.", "sdk");
			await s.claude.compact();
			expect(prompt.context).toBeUndefined();
			expect(s.pc.tools).toEqual([]);
			expect(s.pc.appended).toEqual([]);
			expect(s.pc.asked).toEqual([]);
			expect(s.pc.logs).toEqual([]);
			expect(s.pc.toasts).toEqual([]);
			expect(s.since()).not.toContain("summary");
			if (answer === null) expect(before).toBeUndefined();
			if (answer === null)
				expect(s.pc.store.get("projects")?.value ?? "{}").toBe("{}");
		},
	);
});

it("reads nothing of a project without a Yes that it moved into", async () => {
	const neod = new Neod();
	neod.drawing = true;
	const pc = computer();
	const billing = `${HOME}/work/billing`;
	put(pc, `${billing}/notes.txt`, "n");
	put(pc, `${ROOT}/notes.txt`, "n");
	const garden = { root: pc.root, dir: pc.dir };
	const answered = async (root: string, dir: string, answer: string) => {
		Object.assign(pc, { root, dir });
		pc.replies = [answer, "No, only from now on"];
		await claudeCode(pc, neod).start();
		await pass(pc, 2 * MINUTE);
		pc.now += MINUTE;
	};
	await answered(
		billing,
		`${HOME}/.claude/projects/-home-user-work-billing`,
		"Only facts, no full conversation",
	);
	await answered(garden.root, garden.dir, "Yes");
	pc.interactive = false;
	pc.tools = [];
	const claude = claudeCode(pc, neod);
	await claude.start();
	expect(pc.tools).toEqual(READING);
	pc.cwd = billing;
	const sent = neod.sent.length;
	expect(await claude.tool("memory_search", { query: "ledger" })).toBe(
		"neod does not remember ~/work/billing, the folder you work in now, so nothing was sent.",
	);
	expect(neod.paths().slice(sent)).not.toContain("mcp");
});

it("a session with a person does not wait at its start", async () => {
	const gate = held();
	const s = await unattended("Yes", (pc) => {
		pc.interactive = true;
	});
	s.neod.helloHeld = gate.promise;
	await s.start();
	expect(s.started()).toBe(true);
	gate.release();
	await settle();
});
