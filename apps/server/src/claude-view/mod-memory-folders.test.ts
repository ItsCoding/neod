// A folder's path says little: another project may stand there now, or nothing. In doubt nothing leaves and the owner is asked,
// and what waits is passed over nowhere. Made-up files and words only.

import { describe, expect, it } from "vitest";
import {
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	HOME,
	Neod,
	pass,
	ROOT,
	SESSION,
	settle,
	write,
} from "./mod-memory-harness.js";

const VALUE = "VALUEq7-lantern-9";
const GARDEN = "https://git.example.com/user/garden-planner";
const CLIENT = "https://git.example.com/client/ledger";
const NEXT = "33333333-3333-4333-8333-333333333333";
const OTHER = `${HOME}/work/billing`;
const OTHER_DIR = `${HOME}/.claude/projects/-home-user-work-billing`;
const DAY = 86_400_000;

let serial = 0;
const row = (type: string, extra: object, at: number, cwd: string) => ({
	type,
	uuid: `dddddddd-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
	timestamp: new Date(at + serial).toISOString(),
	cwd,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const typed = (text: string, at: number, cwd = ROOT) =>
	row(
		"user",
		{
			origin: { kind: "human" },
			promptSource: "typed",
			message: { role: "user", content: text },
		},
		at,
		cwd,
	);
const ran = (command: string, printed: string, at: number, cwd = ROOT) => {
	const id = `t${serial}`;
	const input = { command };
	return [
		row(
			"assistant",
			{
				message: {
					id: `msg_${serial}`,
					role: "assistant",
					content: [{ type: "tool_use", id, name: "Bash", input }],
				},
			},
			at,
			cwd,
		),
		row(
			"user",
			{
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: printed }],
				},
				toolUseResult: { stdout: printed, stderr: "" },
			},
			at,
			cwd,
		),
	];
};
const lines = (rows: unknown[]) =>
	rows.map((r) => `${JSON.stringify(r)}\n`).join("");

type Files = Record<string, string>;
const fill = (pc: Computer, files: Files, root = ROOT) => {
	for (const [name, text] of Object.entries(files))
		write(pc, `${root}/${name}`, text);
};
const empty = (pc: Computer, root = ROOT) => {
	for (const path of [...pc.files.keys()])
		if (path.startsWith(`${root}/`)) pc.files.delete(path);
};
const move = (pc: Computer, from: string, to: string) => {
	for (const [path, file] of [...pc.files])
		if (path.startsWith(`${from}/`)) {
			pc.files.delete(path);
			pc.files.set(to + path.slice(from.length), file);
		}
};
const clone = (pc: Computer, origin: string, root = ROOT) => {
	write(pc, `${root}/.git/HEAD`, "ref: refs/heads/main\n");
	write(pc, `${root}/.git/config`, `[remote "origin"]\n\turl = ${origin}\n`);
};

/** Claude Code started in a folder, and what is answered there. */
async function start(
	pc: Computer,
	neod: Neod,
	replies: string[],
	{
		root = ROOT,
		dir = DIR,
		remote = null,
		session = SESSION,
		git = remote !== null,
	}: {
		root?: string;
		dir?: string;
		remote?: string | null;
		session?: string;
		git?: boolean;
	} = {},
) {
	pc.root = root;
	pc.dir = dir;
	pc.repo = git ? { root, remote } : null;
	pc.replies = [...replies];
	const file = `${dir}/${session}.jsonl`;
	if (!pc.files.has(file)) write(pc, file, "");
	const claude = claudeCode(pc, neod, undefined, session);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	pc.now += 60_000;
	return {
		claude,
		async says(...rows: unknown[]) {
			append(pc, file, lines(rows));
			await this.turn();
		},
		async turn() {
			pc.now += 10_000;
			await claude.turn();
			await pass(pc, 120_000);
			pc.now += 60_000;
		},
	};
}
const world = (files: Files = {}) => {
	const pc = computer();
	pc.bare = true;
	fill(pc, files);
	pc.now += 5_000;
	return { pc, neod: new Neod() };
};
/** How often the first question was asked. */
const asked = (pc: Computer) =>
	pc.asked.filter(({ options }) => options.includes("Yes")).length;
const olderAsked = (pc: Computer) =>
	pc.asked.filter(({ question }) => question.startsWith("Send the older"));
/** Whether neod was last told that something of the project waits. */
const waits = (neod: Neod, name = "garden-planner") =>
	neod.sent
		.filter((s) => s.url.endsWith("/hello"))
		.flatMap((s) => JSON.parse(s.body).folders)
		.filter((folder) => folder.name === name)
		.at(-1)?.waits === true;

describe("a folder told by its path only, at the start of Claude Code", () => {
	const now = async (before: Files, after: Files | null) => {
		const { pc, neod } = world(before);
		const first = await start(pc, neod, ["Yes"]);
		await first.says(typed("OLD words", pc.now));
		expect(neod.bytes()).toContain("OLD words");
		const questions = asked(pc);
		pc.now += DAY;
		if (after === null) empty(pc);
		else {
			for (const name of Object.keys(before))
				if (after[name] !== before[name]) pc.files.delete(`${ROOT}/${name}`);
			for (const [name, text] of Object.entries(after))
				if (text !== before[name]) write(pc, `${ROOT}/${name}`, text);
		}
		const second = await start(pc, neod, [], { session: NEXT });
		await second.says(typed("NEW plans", pc.now));
		return {
			again: asked(pc) > questions,
			sent: neod.bytes().includes("NEW plans"),
		};
	};
	const README = { "README.md": "garden" };

	it.each<[string, Files, Files | null]>([
		[
			"one name is the same",
			README,
			{ "README.md": "client", "notes/a.txt": "x", "main.py": "y" },
		],
		["all names are the same", README, { "README.md": "client" }],
		[
			"only a settings folder is the same",
			{ ".claude/settings.local.json": "{}" },
			{ ".claude/settings.local.json": "{ } ", "clients.csv": "x" },
		],
		[
			"the usual names of such a project are the same",
			{ "package.json": "{1}", "README.md": "old", "src/a.ts": "a" },
			{
				"package.json": '{"name":"client"}',
				"README.md": "new client",
				"src/b.ts": "b",
				".env": "K=v",
			},
		],
		[
			"one file of three is equal",
			{ "a.md": "1", "b.md": "2", LICENSE: "MIT" },
			{ "a.md": "11", "c.md": "3", LICENSE: "MIT" },
		],
		["it is empty now", { "old.py": "x" }, null],
	])("is asked about anew where %s", async (_what, before, after) => {
		expect(await now(before, after)).toEqual({ again: true, sent: false });
	});

	it.each<[string, Files, Files]>([
		[
			"nothing changed",
			{ ...README, "src/a.ts": "a" },
			{ ...README, "src/a.ts": "a" },
		],
		[
			"half of its files are as they were",
			{ "a.md": "1", "b.md": "2" },
			{ "a.md": "1", "b.md": "22", "c.md": "3", "d.md": "4" },
		],
		[
			"only files in its folders tell",
			{ "one/a.md": "1", "two/b.md": "2" },
			{ "one/a.md": "1", "two/b.md": "2" },
		],
	])("goes on where %s", async (_what, before, after) => {
		expect(await now(before, after)).toEqual({ again: false, sent: true });
	});

	it("is asked about anew where it was empty and still is", async () => {
		const { pc, neod } = world();
		await start(pc, neod, ["Yes"]);
		pc.now += DAY;
		const second = await start(pc, neod, [], { session: NEXT });
		await second.says(typed("NEW plans", pc.now));
		expect(asked(pc)).toBe(2);
		expect(neod.bytes()).not.toContain("NEW plans");
	});

	it("keeps its answer when something else stood there for a while, and only a script ran in that", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		await start(pc, neod, ["Yes"]);
		const kept = pc.files.get(`${ROOT}/a.md`);
		empty(pc);
		fill(pc, { "client.md": "x" });
		pc.interactive = false;
		const script = await start(pc, neod, [], { session: NEXT });
		await script.says(typed("SCRIPT words", pc.now));
		expect(neod.bytes()).not.toContain("SCRIPT");
		empty(pc);
		pc.files.set(`${ROOT}/a.md`, kept as never);
		pc.interactive = true;
		const last = await start(pc, neod, []);
		await last.says(typed("GARDEN words", pc.now));
		expect(asked(pc)).toBe(1);
		expect(neod.bytes()).toContain("GARDEN words");
	});

	it("keeps its answer after a day of Claude's own changes", async () => {
		const { pc, neod } = world({ "main.py": "1" });
		const first = await start(pc, neod, ["Yes"]);
		// a turn in which file after file is written, and none stays as it was
		await first.claude.emit("turn.start", { turnId: "t", text: "" });
		for (const files of [
			{ "main.py": "print(1)" },
			{ "util.py": "x" },
			{ "main.py": "import util" },
			{ "test.py": "y", "util.py": "xx" },
		] as Files[]) {
			fill(pc, files);
			await pass(pc, 5_000);
		}
		await first.says(typed("ALL written", pc.now));
		expect(neod.bytes()).toContain("ALL written");
		await start(pc, neod, [], { session: NEXT });
		expect(asked(pc)).toBe(1);
	});
});

describe("what was written while something else stood in the folder", () => {
	const OLDER = ["Yes", "Yes, send this session"];

	it("is not sent with the older sessions of the new one, whatever was answered then", async () => {
		const { pc, neod } = world({ "diary.txt": "private" });
		const first = await start(pc, neod, ["No"]);
		await first.says(typed("DIARY words", pc.now));
		empty(pc);
		pc.now += DAY;
		fill(pc, { "new.py": "print()" });
		const second = await start(pc, neod, OLDER, { session: NEXT });
		await second.says(typed("NEW words", pc.now));
		expect(asked(pc)).toBe(2);
		// there is none of its own, so nothing is promised either
		expect(olderAsked(pc)).toEqual([]);
		expect(neod.bytes()).toContain("NEW words");
		expect(neod.bytes()).not.toContain("DIARY");
	});

	it("is not counted in the question, which says so", async () => {
		const { pc, neod } = world({ "diary.txt": "private" });
		const first = await start(pc, neod, ["No"]);
		await first.says(typed("DIARY words", pc.now));
		empty(pc);
		pc.now += DAY;
		fill(pc, { "new.py": "print()" });
		const second = await start(pc, neod, ["Ask later"], { session: NEXT });
		await second.says(typed("OWN older words", pc.now));
		const third = await start(pc, neod, OLDER, {
			session: "44444444-4444-4444-8444-444444444444",
		});
		await third.turn();
		expect(olderAsked(pc)).toHaveLength(1);
		expect(olderAsked(pc)[0]?.question).toContain("There is 1 older session");
		expect(olderAsked(pc)[0]?.question).toContain("Something else stood");
		expect(neod.bytes()).toContain("OWN older words");
		expect(neod.bytes()).not.toContain("DIARY");
	});

	it("nor where both are repositories with addresses", async () => {
		const { pc, neod } = world();
		clone(pc, CLIENT);
		const first = await start(pc, neod, ["No"], { remote: CLIENT });
		await first.says(typed("CLIENT words", pc.now));
		empty(pc);
		pc.now += DAY;
		clone(pc, GARDEN);
		const second = await start(pc, neod, OLDER, {
			remote: GARDEN,
			session: NEXT,
		});
		await second.says(typed("GARDEN words", pc.now));
		expect(neod.bytes()).toContain("GARDEN words");
		expect(neod.bytes()).not.toContain("CLIENT words");
	});

	it("nor under a Yes for everything that the new one had before", async () => {
		const { pc, neod } = world();
		clone(pc, CLIENT);
		const first = await start(pc, neod, ["No"], { remote: CLIENT });
		await first.says(typed("CLIENT words", pc.now));
		// the other folder of the garden, with an older session of its own
		clone(pc, GARDEN, OTHER);
		write(pc, `${OTHER_DIR}/${NEXT}.jsonl`, lines([typed("OLDER", 0, OTHER)]));
		await start(pc, neod, OLDER, {
			root: OTHER,
			dir: OTHER_DIR,
			remote: GARDEN,
		});
		expect(neod.bytes()).toContain("OLDER");
		empty(pc);
		pc.now += DAY;
		clone(pc, GARDEN);
		const questions = asked(pc);
		const last = await start(pc, neod, [], { remote: GARDEN, session: NEXT });
		await last.says(typed("GARDEN words", pc.now));
		expect(asked(pc)).toBe(questions);
		expect(neod.bytes()).toContain("GARDEN words");
		expect(neod.bytes()).not.toContain("CLIENT words");
	});

	it("but a folder that only got an address keeps its older sessions", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		const first = await start(pc, neod, ["Ask later"]);
		await first.says(typed("BEFORE words", pc.now));
		clone(pc, GARDEN);
		const second = await start(pc, neod, OLDER, {
			remote: GARDEN,
			session: NEXT,
		});
		await second.turn();
		expect(neod.bytes()).toContain("BEFORE words");
	});
});

describe("rows of a folder that is gone, empty or in doubt", () => {
	/** Rows of one project that are not sent yet, while another one's session sends. */
	const left = async (change: (pc: Computer) => void) => {
		const { pc, neod } = world({ "src/a.ts": "x", ".env": `K=${VALUE}\n` });
		fill(pc, { "b.ts": "y" }, OTHER);
		await start(pc, neod, ["Yes"]);
		const other = await start(pc, neod, ["Yes"], {
			root: OTHER,
			dir: OTHER_DIR,
		});
		append(
			pc,
			`${DIR}/${SESSION}.jsonl`,
			lines([
				typed(`MESSAGE with ${VALUE}`, pc.now),
				...ran("pnpm test", `PRINTED ${VALUE}`, pc.now),
			]),
		);
		change(pc);
		await other.says(typed("BILLING goes on", pc.now, OTHER));
		expect(neod.bytes()).toContain("BILLING goes on");
		return { pc, neod, other };
	};
	const AWAY = `${HOME}/work/garden-renamed`;

	it("go, cut, while it is there", async () => {
		const { neod } = await left(() => {});
		expect(neod.bytes()).toContain("MESSAGE with [secret removed");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	for (const [what, change] of [
		["moved away", (pc: Computer) => move(pc, ROOT, AWAY)],
		["emptied", (pc: Computer) => empty(pc)],
		[
			"replaced",
			(pc: Computer) => {
				move(pc, ROOT, AWAY);
				fill(pc, { "other.md": "z" });
			},
		],
	] as const)
		it(`all wait while it is ${what}, and go when it is back`, async () => {
			const { pc, neod, other } = await left(change);
			expect(neod.bytes()).not.toMatch(/MESSAGE|PRINTED|VALUE/);
			await other.turn();
			const said = () =>
				pc.logs.filter((l) => l.includes("~/work/garden-planner"));
			expect(said()).toHaveLength(1);
			expect(said()[0]).toContain(
				what === "replaced" ? "no longer is the project" : "waits on this",
			);
			expect(waits(neod)).toBe(true);
			empty(pc);
			if (what === "emptied")
				fill(pc, { "src/a.ts": "x", ".env": `K=${VALUE}\n` });
			else move(pc, AWAY, ROOT);
			await other.turn();
			await other.turn();
			const texts = neod.all().map((r) => `${r.text} ${r.output ?? ""}`);
			expect(texts.filter((t) => t.includes("MESSAGE"))).toHaveLength(1);
			expect(texts.filter((t) => t.includes("PRINTED"))).toHaveLength(1);
			expect(neod.bytes()).not.toContain("VALUE");
			expect(neod.known).toBe(0);
			expect(waits(neod)).toBe(false);
			// and it is said again when it happens again
			append(
				pc,
				`${DIR}/${SESSION}.jsonl`,
				lines([typed("LATER words", pc.now)]),
			);
			change(pc);
			await other.turn();
			expect(neod.bytes()).not.toContain("LATER");
			expect(said()).toHaveLength(2);
		});

	it("wait no longer after a No, and are not sent by a later Yes", async () => {
		const { pc, neod, other } = await left((c) => move(c, ROOT, AWAY));
		expect(waits(neod)).toBe(true);
		neod.decide("no");
		await other.turn();
		await other.turn();
		expect(waits(neod)).toBe(false);
		neod.decide("yes");
		move(pc, AWAY, ROOT);
		const back = await start(pc, neod, [], { session: NEXT });
		await back.says(typed("BACK again", pc.now));
		expect(neod.bytes()).toContain("BACK again");
		expect(neod.bytes()).not.toMatch(/MESSAGE|PRINTED|VALUE/);
	});

	it("are not sent by the folder's new name, which has a question of its own", async () => {
		const { pc, neod } = await left((c) => move(c, ROOT, AWAY));
		const questions = asked(pc);
		await start(pc, neod, ["Yes"], {
			root: AWAY,
			dir: `${HOME}/.claude/projects/-home-user-work-garden-renamed`,
		});
		expect(asked(pc)).toBe(questions + 1);
		expect(neod.bytes()).not.toMatch(/MESSAGE|PRINTED|VALUE/);
	});

	it("hold what comes after them in the same conversation, not what came before", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		fill(pc, { "b.ts": "y" }, OTHER);
		await start(pc, neod, ["Yes"], { root: OTHER, dir: OTHER_DIR });
		// one project with two folders: two clones
		clone(pc, GARDEN);
		clone(pc, GARDEN, `${HOME}/work/two`);
		await start(pc, neod, ["Yes"], {
			remote: GARDEN,
			root: `${HOME}/work/two`,
			dir: `${HOME}/.claude/projects/-home-user-work-two`,
		});
		const here = await start(pc, neod, [], { remote: GARDEN });
		empty(pc, `${HOME}/work/two`);
		await here.says(
			typed("ONE", pc.now),
			typed("TWO", pc.now, `${HOME}/work/two`),
			typed("THREE", pc.now),
		);
		expect(neod.bytes()).toContain("ONE");
		expect(neod.bytes()).not.toMatch(/TWO|THREE/);
		clone(pc, GARDEN, `${HOME}/work/two`);
		await here.turn();
		expect(
			neod
				.all()
				.map((r) => r.text)
				.filter((t) => /^[A-Z]+$/.test(t)),
		).toEqual(["ONE", "TWO", "THREE"]);
	});

	it("hold nothing up where they were written before the answer", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		const before = pc.now - DAY;
		const two = `${HOME}/work/two`;
		clone(pc, GARDEN);
		clone(pc, GARDEN, two);
		await start(pc, neod, ["Yes"], {
			remote: GARDEN,
			root: two,
			dir: `${HOME}/.claude/projects/-home-user-work-two`,
		});
		const here = await start(pc, neod, [], { remote: GARDEN });
		empty(pc, two);
		await here.says(typed("EARLY", before, two), typed("LATE", pc.now));
		expect(neod.bytes()).toContain("LATE");
		expect(neod.bytes()).not.toContain("EARLY");
	});

	it("wait while the repository has no address any more, and go when it has it again", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		clone(pc, GARDEN);
		const one = await start(pc, neod, ["Yes"], { remote: GARDEN });
		write(pc, `${ROOT}/.git/config`, "[core]\n");
		await one.says(typed("WITHOUT words", pc.now));
		expect(neod.bytes()).not.toContain("WITHOUT");
		clone(pc, GARDEN);
		await one.turn();
		expect(neod.bytes()).toContain("WITHOUT words");
	});

	it("wait where only a script ran since the folder got an address, and it is asked about when it has none again", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		await start(pc, neod, ["Yes"]);
		clone(pc, GARDEN);
		pc.interactive = false;
		const script = await start(pc, neod, [], {
			remote: GARDEN,
			session: NEXT,
		});
		await script.says(typed("SCRIPT words", pc.now));
		expect(neod.bytes()).not.toContain("SCRIPT");
		expect(waits(neod)).toBe(true);
		for (const name of ["HEAD", "config"])
			pc.files.delete(`${ROOT}/.git/${name}`);
		pc.interactive = true;
		const last = await start(pc, neod, []);
		await last.turn();
		expect(asked(pc)).toBe(2);
		expect(neod.bytes()).not.toContain("SCRIPT");
	});

	it("wait where nobody could be asked, until somebody answers", async () => {
		const { pc, neod } = world({ "a.md": "1" });
		await start(pc, neod, ["Yes"]);
		clone(pc, GARDEN);
		pc.interactive = false;
		const script = await start(pc, neod, [], {
			remote: GARDEN,
			session: NEXT,
		});
		await script.says(typed("SCRIPT words", pc.now));
		expect(neod.bytes()).not.toContain("SCRIPT");
		pc.interactive = true;
		await start(pc, neod, ["Yes", "Yes, send this session"], {
			remote: GARDEN,
			session: "44444444-4444-4444-8444-444444444444",
		});
		await settle();
		expect(neod.bytes()).toContain("SCRIPT words");
	});
});

describe("a new project that becomes a repository", () => {
	const commit = (pc: Computer) => {
		const id = "a".repeat(40);
		write(pc, `${ROOT}/.git/config`, "[core]\n");
		write(pc, `${ROOT}/.git/HEAD`, "ref: refs/heads/main\n");
		write(pc, `${ROOT}/.git/refs/heads/main`, `${id}\n`);
		write(pc, `${ROOT}/.git/logs/HEAD`, `${"0".repeat(40)} ${id} u 1 +0\tc\n`);
	};

	it("is the same when its names are, also with every file changed", async () => {
		const { pc, neod } = world({ "main.py": "print(1)\n" });
		const one = await start(pc, neod, ["Yes"]);
		fill(pc, { "main.py": "print('two')\n" });
		commit(pc);
		await one.says(typed("COMMIT it", pc.now));
		expect(neod.bytes()).toContain("COMMIT it");
	});

	it("waits where it could be another one, and nothing is lost", async () => {
		const { pc, neod } = world({ "main.py": "print(1)\n" });
		const one = await start(pc, neod, ["Yes"]);
		const before = pc.files.get(`${ROOT}/main.py`);
		fill(pc, { "main.py": "print('two')\n", "more.py": "x" });
		commit(pc);
		await one.says(typed("COMMIT it", pc.now));
		expect(neod.bytes()).not.toContain("COMMIT it");
		pc.files.set(`${ROOT}/main.py`, before as never);
		await one.turn();
		expect(neod.bytes()).toContain("COMMIT it");
	});
});

it("a repository without an address is known by its commits alone, not by an equal file", async () => {
	const { pc, neod } = world({ LICENSE: "MIT", "a.md": "1" });
	const git = (id: string) => {
		write(pc, `${ROOT}/.git/config`, "[core]\n");
		write(pc, `${ROOT}/.git/HEAD`, `${id}\n`);
	};
	git("a".repeat(40));
	const one = await start(pc, neod, ["Yes"], { git: true });
	await one.says(typed("FIRST", pc.now));
	expect(neod.bytes()).toContain("FIRST");
	git("b".repeat(40));
	await one.says(typed("SECOND", pc.now));
	expect(neod.bytes()).not.toContain("SECOND");
});
