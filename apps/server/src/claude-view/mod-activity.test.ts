import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryActivityEvent } from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
	type Computer,
	claudeCode,
	computer,
	Neod,
	pass,
	ROOT,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

// What the mod reports about the work: tokens, limits, cost, commits and pull requests, and above all what it does not report.
const YES = ["Yes", "No, only from now on"];
const FACTS = ["Only facts, no full conversation"];
const NO = ["No"];
const HOUR = 3_600_000;
const REMOTE = "https://github.com/example-user/garden-planner.git";
const EMAIL = "user@example.com";
const SHA = "a".repeat(40);
const RESET = new Date(START + 3 * HOUR).toISOString();
const SUBJECT = "raise the garden beds";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** `git` as the mod asks it: the address, then the log. */
const fakeGit =
	(log: string) =>
	(argv: string[]): { exitCode: number; stdout: string } =>
		argv.includes("user.email")
			? { exitCode: 0, stdout: `${EMAIL}\n` }
			: argv.includes("log")
				? { exitCode: 0, stdout: log }
				: { exitCode: 1, stdout: "" };
/** One commit as `git log` writes it: its id, when and by whom it was written, who committed it, the branch, the subject. */
const logged = (
	sha: string,
	subject = SUBJECT,
	email = EMAIL,
	// after the answer: nothing from before it leaves
	at = START + 10_000,
	author = EMAIL,
) =>
	`\0${sha}\t${at / 1000}\t${author}\t${email}\trefs/heads/feat/beds\t${subject}\n\n3\t1\tsrc/NAME-beds.ts\n-\t-\tpicture.png\n`;

/** A history of `count` commits, newest first, as `git log -n <n> --skip=<s>` pages through it. */
const history =
	(count: number, fits = Number.POSITIVE_INFINITY) =>
	(argv: string[]) => {
		if (argv.includes("user.email"))
			return { exitCode: 0, stdout: `${EMAIL}\n` };
		const size = Number(argv[argv.indexOf("-n") + 1]);
		const skip = Number(
			argv.find((a) => a.startsWith("--skip="))?.slice(7) ?? 0,
		);
		const page = Array.from(
			{ length: Math.max(0, Math.min(size, count - skip)) },
			(_, i) =>
				logged(
					(skip + i).toString(16).padStart(40, "0"),
					`commit ${skip + i}`,
					EMAIL,
					START + 10_000 + (count - skip - i) * 1000,
				),
		);
		// what git wrote past the limit is cut off, in the middle of a commit
		return page.length > fits
			? {
					exitCode: 0,
					stdout: `${page.slice(0, fits).join("")}\0half`,
					isStdoutTruncated: true,
				}
			: { exitCode: 0, stdout: page.join("") };
	};

const usage = (extra: object = {}) => ({
	turnId: "turn-1",
	index: 0,
	answer: "",
	toolUses: [],
	stopReason: "end_turn",
	usage: {
		model: "claude-opus-5-6",
		input_tokens: 10,
		output_tokens: 20,
		cache_read_input_tokens: 30,
		cache_creation_input_tokens: 40,
	},
	...extra,
});

async function session(
	replies: string[],
	change: Partial<Computer> = {},
	drawing = false,
) {
	const pc = Object.assign(computer(), { replies: [...replies] }, change);
	const neod = new Neod();
	neod.drawing = drawing;
	const claude = claudeCode(pc, neod);
	await claude.start();
	await pass(pc, 90_000);
	const step = (e: object = {}, result: object = usage()) =>
		claude.step({ turnId: "turn-1", index: 0, ...e }, result);
	const turn = async () => {
		await claude.turn();
		await pass(pc, 1_000);
	};
	const events = () => neod.activity.get(SESSION) ?? [];
	const of = <T extends MemoryActivityEvent["type"]>(type: T) =>
		events().filter(
			(e): e is Extract<MemoryActivityEvent, { type: T }> => e.type === type,
		);
	return { pc, neod, claude, step, turn, events, of };
}

const repo = { root: ROOT, remote: REMOTE };

describe("what a folder answered Yes reports", () => {
	it("tokens per request with what the request cost; a subagent's request is marked and counted once", async () => {
		const s = await session(YES, { cost: { usd: 0 } });
		s.pc.cost = { usd: 0.25 };
		await s.step();
		s.pc.cost = { usd: 0.375 };
		await s.step({ agentId: "a1" });
		await s.turn();
		await s.turn();
		expect(s.of("usage")).toEqual([
			expect.objectContaining({
				key: "turn-1:main:0",
				model: "claude-opus-5-6",
				agent: false,
				input: 10,
				output: 20,
				cacheRead: 30,
				cacheWrite: 40,
				cost: 0.25,
			}),
			expect.objectContaining({
				key: "turn-1:a1:0",
				agent: true,
				cost: 0.125,
			}),
		]);
		expect(s.neod.refused).toEqual([]);
	});

	it("what the session had cost before, resumed or before the Yes, is put on no request", async () => {
		// a session that is taken up again brings its cost with it
		const s = await session(NO, { cost: { usd: 4 } });
		s.pc.cost = { usd: 5 };
		await s.step();
		s.neod.decide("yes");
		await pass(s.pc, 120_000);
		await s.turn();
		await s.turn();
		s.pc.cost = { usd: 5.5 };
		await s.step({ index: 1 }, usage({ index: 1 }));
		await s.turn();
		expect(s.of("usage").map((u) => u.cost)).toEqual([0.5]);
	});

	it("a request neod has no price for says no cost, one with a price still does", async () => {
		const s = await session(YES, { cost: { usd: 0 } });
		s.pc.cost = { usd: 0, hasUnknownPrice: true };
		await s.step();
		s.pc.cost = { usd: 0.5, hasUnknownPrice: true };
		await s.step({ index: 1 }, usage({ index: 1 }));
		await s.turn();
		expect(s.of("usage")[0]).not.toHaveProperty("cost");
		expect(s.of("usage")[1]).toMatchObject({ cost: 0.5 });
	});

	it("limit readings once per whole percent, with the account only as a hash", async () => {
		const s = await session(YES, {
			accountId: "MARKACCOUNT",
			rateLimits: [
				{ kind: "five_hour", percentUsed: 40.2, resetsAt: RESET },
				{ kind: "seven_day", percentUsed: 10, resetsAt: RESET },
				{ kind: "unheard_of", percentUsed: 1 },
			],
		});
		await s.turn();
		s.pc.rateLimits[0] = {
			kind: "five_hour",
			percentUsed: 40.8,
			resetsAt: RESET,
		};
		await s.turn();
		s.pc.rateLimits[0] = {
			kind: "five_hour",
			percentUsed: 41,
			resetsAt: RESET,
		};
		await s.turn();
		expect(s.of("limit").map((l) => [l.window, l.percent])).toEqual([
			["five_hour", 40.2],
			["seven_day", 10],
			["five_hour", 41],
		]);
		expect(s.of("limit")[0]?.account).toMatch(/^[0-9a-f]{16}$/);
		expect(s.neod.bytes()).not.toContain("MARKACCOUNT");
	});

	it("an unchanged reading is said again after a quarter of an hour", async () => {
		const s = await session(YES, {
			rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: RESET }],
		});
		await s.turn();
		await pass(s.pc, 5 * 60_000);
		await s.turn();
		expect(s.of("limit")).toHaveLength(1);
		await pass(s.pc, 11 * 60_000);
		await s.turn();
		await s.turn();
		expect(s.of("limit")).toHaveLength(2);
		expect(
			(s.of("limit")[1]?.at ?? 0) - (s.of("limit")[0]?.at ?? 0),
		).toBeGreaterThanOrEqual(15 * 60_000);
	});

	it("empty rate limits send no reading", async () => {
		const s = await session(YES);
		await s.step();
		await s.turn();
		expect(s.of("limit")).toEqual([]);
	});

	it("the owner's commits with their lines, without a file name, each once", async () => {
		const s = await session(YES, {
			repo,
			git: fakeGit(
				logged(SHA) + logged("b".repeat(40), "theirs", "other@example.com"),
			),
		});
		await s.turn();
		await s.turn();
		expect(s.of("commit")).toEqual([
			{
				type: "commit",
				at: START + 10_000,
				author: expect.stringMatching(/^[0-9a-f]{16}$/),
				nth: 0,
				sha: SHA,
				branch: "feat/beds",
				added: 3,
				removed: 1,
				files: 2,
				subject: SUBJECT,
				byClaude: false,
			},
		]);
		expect(s.neod.bytes()).not.toContain("NAME-beds");
		expect(s.neod.bytes()).not.toContain("theirs");
		expect(s.neod.bytes()).not.toContain(EMAIL);
	});

	it("a commit from before the Yes stays here", async () => {
		const s = await session(YES, {
			repo,
			git: fakeGit(logged(SHA, SUBJECT, EMAIL, START + 1000)),
		});
		await s.turn();
		expect(s.of("commit")).toEqual([]);
		expect(s.neod.bytes()).not.toContain(SUBJECT);
	});

	it("a Yes given in the app: what was committed before it stays here", async () => {
		const s = await session(NO, { repo, git: fakeGit(logged(SHA)) });
		s.neod.decide("yes");
		await pass(s.pc, 120_000);
		await s.turn();
		await s.turn();
		// it was asked, the folder reports now, and the commit is older than the Yes
		expect(s.pc.ran.some((argv) => argv.includes("log"))).toBe(true);
		expect(s.of("commit")).toEqual([]);
	});

	it("a commit Claude made is marked", async () => {
		const s = await session(YES, { repo, git: fakeGit("") });
		await s.claude.toolCall(
			{ tool: "Bash", command: "git commit -m beds" },
			{
				result: {
					gitOperation: {
						commit: { sha: SHA.slice(0, 7), kind: "committed" },
					},
				},
			},
		);
		s.pc.git = fakeGit(logged(SHA));
		await s.turn();
		expect(s.of("commit")[0]?.byClaude).toBe(true);
	});

	it("no commit from before the Yes goes without older", async () => {
		const s = await session(YES, { repo, git: fakeGit("") });
		await s.turn();
		const log = s.pc.ran.find((argv) => argv.includes("log")) as string[];
		const since = Date.parse(
			(log.find((a) => a.startsWith("--since=")) as string).slice(8),
		);
		expect(since).toBeGreaterThanOrEqual(START - 60_000);
	});

	it("with older sessions sent too, commits still start at the Yes", async () => {
		const pc = computer();
		for (const name of ["older-a", "older-b"])
			write(pc, `${pc.dir}/${name}.jsonl`, "{}\n", START - 48 * HOUR);
		const s = await session(["Yes", "Yes, send these 2 sessions"], {
			files: pc.files,
			repo,
			git: fakeGit(
				logged(SHA, SUBJECT, EMAIL, START + 10_000) +
					logged(
						"b".repeat(40),
						"written before the yes",
						EMAIL,
						START - 24 * HOUR,
					),
			),
		});
		await s.turn();
		await pass(s.pc, 120_000);
		await s.turn();
		expect(s.of("commit").map((c) => c.sha)).toEqual([SHA]);
		expect(s.neod.bytes()).not.toContain("written before the yes");
	});

	it("a rebased or amended commit keeps who and when it was written", async () => {
		const s = await session(YES, { repo, git: fakeGit(logged(SHA)) });
		await s.turn();
		// the same work under a new id, committed later
		s.pc.git = fakeGit(logged("c".repeat(40), "raise the beds higher"));
		await pass(s.pc, 60_000);
		await s.turn();
		await s.turn();
		const [first, second] = s.of("commit");
		expect(second).toMatchObject({ at: first?.at, author: first?.author });
		expect(second?.sha).not.toBe(first?.sha);
	});

	it("where the old and the rewritten commit are both listed, the rewritten one is sent after it", async () => {
		// `git log` lists the newer one first; neod keeps the one it got last
		const s = await session(YES, {
			repo,
			git: fakeGit(logged("c".repeat(40)) + logged(SHA)),
		});
		await s.turn();
		expect(s.of("commit").map((c) => [c.sha, c.nth])).toEqual([
			[SHA, 0],
			["c".repeat(40), 0],
		]);
	});

	it("rebasing work from before the Yes sends nothing of it", async () => {
		// written before the yes, committed anew after it: `--since` lists it, its author time tells
		const s = await session(YES, {
			repo,
			git: fakeGit(logged(SHA, "old work, rebased", EMAIL, START - 10 * HOUR)),
		});
		await s.turn();
		expect(s.of("commit")).toEqual([]);
		expect(s.neod.bytes()).not.toContain("old work, rebased");
	});

	it("more commits than one page of git are all reported", async () => {
		const s = await session(YES, { repo, git: history(450) });
		await s.turn();
		await s.turn();
		expect(s.of("commit")).toHaveLength(450);
	});

	it("and where git's output is cut off, the next pages bring the rest", async () => {
		const s = await session(YES, { repo, git: history(120, 30) });
		await s.turn();
		await s.turn();
		expect(s.of("commit")).toHaveLength(120);
	});

	it("each clone or worktree of a repository has its own place in the history", async () => {
		const s = await session(YES, { repo, git: fakeGit(logged(SHA)) });
		await s.turn();
		const keys = [...s.pc.store.keys()].filter((k) =>
			k.startsWith("activity.git."),
		);
		expect(keys).toHaveLength(1);
		expect(keys[0]).toContain(ROOT);
	});

	it("a pull request of this repository, and nothing of another", async () => {
		const s = await session(YES, { repo });
		const bash = (pr: object) =>
			s.claude.toolCall(
				{ tool: "Bash", command: "gh pr create" },
				{ result: { gitOperation: { pr } } },
			);
		const url = "https://github.com/example-user/garden-planner/pull/7";
		await bash({ number: 7, action: "created", url });
		await bash({
			number: 9,
			action: "created",
			url: "https://github.com/example-user/other-repo/pull/9",
		});
		await bash({ number: 8, action: "merged" });
		await bash({ number: 7, action: "merged" });
		await bash({ number: 7, action: "closed", changed: false });
		await bash({ number: 7, action: "auto-merge-enabled", url });
		await s.turn();
		expect(s.of("pr").map((p) => [p.number, p.action, p.url])).toEqual([
			[7, "created", url],
			[7, "merged", undefined],
		]);
		expect(s.neod.bytes()).not.toContain("other-repo");
	});

	it("gitOperation missing or of another shape sends nothing and breaks nothing", async () => {
		const s = await session(YES, { repo });
		for (const result of [
			{},
			{ result: null },
			{ result: { gitOperation: 3 } },
			{ result: { gitOperation: { pr: { number: "x" }, commit: {} } } },
			{ deny: "no" },
		]) {
			const answered = await s.claude.toolCall(
				{ tool: "Bash", command: "ls" },
				result,
			);
			expect(answered).toEqual(result);
		}
		await s.turn();
		expect(s.events()).toEqual([]);
	});
});

describe("what does not leave", () => {
	it("nothing leaves a No folder, not even a limit", async () => {
		const s = await session(NO, {
			repo,
			git: fakeGit(logged(SHA)),
			accountId: "MARKACCOUNT",
			rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: RESET }],
		});
		await s.step();
		await s.turn();
		expect(s.neod.paths().filter((p) => p === "activity")).toEqual([]);
		expect(s.pc.ran).toEqual([]);
	});

	it("nothing leaves a folder that is not answered", async () => {
		const s = await session(["Ask later"], {
			repo,
			git: fakeGit(logged(SHA)),
		});
		await s.step();
		await s.turn();
		expect(s.neod.paths().filter((p) => p === "activity")).toEqual([]);
		expect(s.pc.ran).toEqual([]);
	});

	it("an Only facts folder sends nothing before neod draws facts, and notes nothing", async () => {
		const s = await session(FACTS, {
			repo,
			git: fakeGit(logged(SHA)),
			rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: RESET }],
		});
		await s.step();
		await s.turn();
		expect(s.neod.paths()).not.toContain("activity");
		expect(await s.claude.queued()).toBe(0);
		expect(s.pc.ran).toEqual([]);
	});

	it("an Only facts folder sends numbers: no subject, no branch, no address", async () => {
		const s = await session(
			FACTS,
			{
				repo,
				git: fakeGit(logged(SHA, SUBJECT, EMAIL, START + 80_000)),
			},
			true,
		);
		await s.claude.toolCall(
			{ tool: "Bash", command: "gh pr create" },
			{
				result: {
					gitOperation: {
						pr: {
							number: 7,
							action: "created",
							url: "https://github.com/example-user/garden-planner/pull/7",
						},
					},
				},
			},
		);
		await s.step();
		await s.turn();
		expect(s.of("commit")[0]).toMatchObject({ added: 3, removed: 1 });
		expect(s.of("commit")[0]).not.toHaveProperty("subject");
		expect(s.of("commit")[0]).not.toHaveProperty("branch");
		expect(s.of("pr")[0]).not.toHaveProperty("url");
		expect(s.neod.bytes()).not.toContain(SUBJECT);
		expect(s.neod.bytes()).not.toContain("feat/beds");
	});

	it("a secret in a commit subject is removed", async () => {
		const secret = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
		const s = await session(YES, {
			repo,
			git: fakeGit(logged(SHA, `use ${secret} ENGINE-ONLY-SECRET`)),
		});
		await s.turn();
		expect(s.of("commit")).toHaveLength(1);
		expect(s.neod.bytes()).not.toContain(secret);
		expect(s.neod.bytes()).not.toContain("ENGINE-ONLY-SECRET");
	});

	it("a folder that is no repository of its own is not asked for commits", async () => {
		const s = await session(YES, {
			repo: { root: "/home/user", remote: null },
			git: fakeGit(logged(SHA)),
		});
		await s.turn();
		expect(s.pc.ran).toEqual([]);
	});

	it("what the .env holds is cut from a commit subject and a branch", async () => {
		const s = await session(YES, { repo, git: fakeGit("") });
		write(s.pc, `${ROOT}/.env`, "PUMP_TOKEN=s3cr3tPumpValue9x\n");
		s.pc.git = fakeGit(logged(SHA, "use s3cr3tPumpValue9x for the pump"));
		await s.turn();
		expect(s.of("commit")[0]?.subject).toContain("for the pump");
		expect(s.neod.bytes()).not.toContain("s3cr3tPumpValue9x");
	});

	it("a value of the .env that lies across the cut does not leave in part", async () => {
		const value = "s3cr3tPumpV9x#q";
		const s = await session(YES, { repo, git: fakeGit("") });
		write(s.pc, `${ROOT}/.env`, `PUMP_TOKEN=${value}\n`);
		s.pc.git = fakeGit(logged(SHA, `${"tidy ".repeat(38)}${value}`));
		await s.turn();
		expect(s.of("commit")).toHaveLength(1);
		expect(s.neod.bytes()).not.toContain(value.slice(0, 6));
	});

	it("what waited is not sent once the folder became another project", async () => {
		const s = await session(YES, { repo, git: fakeGit("") });
		s.neod.away = true;
		s.pc.git = fakeGit(logged(SHA));
		await s.step();
		await s.turn();
		expect(await s.claude.queued()).toBeGreaterThan(0);
		write(
			s.pc,
			`${ROOT}/.git/config`,
			'[remote "origin"]\n\turl = https://github.com/example-user/other-project.git\n',
		);
		s.neod.away = false;
		await pass(s.pc, 3_600_000);
		await s.turn();
		expect(s.neod.paths()).not.toContain("activity");
		expect(await s.claude.queued()).toBe(0);
	});

	it("what was noted in a folder that is gone waits", async () => {
		const s = await session(YES, { repo, git: fakeGit("") });
		s.neod.away = true;
		s.pc.git = fakeGit(logged(SHA));
		await s.step();
		await s.turn();
		for (const path of [...s.pc.files.keys()])
			if (path.startsWith(`${ROOT}/`)) s.pc.files.delete(path);
		s.pc.folders.clear();
		s.neod.away = false;
		await pass(s.pc, 3_600_000);
		await s.turn();
		expect(s.neod.paths()).not.toContain("activity");
		expect(await s.claude.queued()).toBeGreaterThan(0);
	});

	it("what waits is dropped when the answer turns to No", async () => {
		const s = await session(YES);
		s.neod.away = true;
		await s.step();
		await s.turn();
		s.neod.away = false;
		s.neod.decide("no");
		await pass(s.pc, 120_000);
		await s.turn();
		await s.turn();
		expect(s.neod.paths().filter((p) => p === "activity")).toEqual([]);
		expect(await s.claude.queued()).toBe(0);
	});
});

describe("delivery", () => {
	it("offline events wait and go later, once", async () => {
		const s = await session(YES);
		s.neod.away = true;
		await s.step();
		await s.turn();
		expect(await s.claude.queued()).toBe(1);
		s.neod.away = false;
		await pass(s.pc, 120_000);
		await s.turn();
		await s.turn();
		expect(s.of("usage")).toHaveLength(1);
		expect(await s.claude.queued()).toBe(0);
	});

	it("an older neod is asked once and left alone", async () => {
		const s = await session(YES);
		s.neod.older = true;
		await s.step();
		await s.turn();
		await pass(s.pc, 120_000);
		await s.turn();
		expect(s.neod.paths().filter((p) => p === "activity")).toHaveLength(1);
	});

	it("two sessions writing at once lose nothing", async () => {
		const s = await session(YES);
		const other = claudeCode(s.pc, s.neod, undefined, SESSION);
		await other.start();
		await pass(s.pc, 90_000);
		await Promise.all([
			s.step({ index: 1 }, usage({ index: 1 })),
			other.step({ turnId: "turn-2", index: 0 }, usage({ turnId: "turn-2" })),
		]);
		await s.turn();
		expect(
			s
				.of("usage")
				.map((u) => u.key)
				.sort(),
		).toEqual(["turn-1:main:1", "turn-2:main:0"]);
	});

	it("the queue stays under its limit", async () => {
		const s = await session(YES);
		s.neod.away = true;
		await s.step();
		const held = s.pc.store.get("activity.queue");
		const list = JSON.parse(held?.value ?? "[]") as object[];
		s.pc.store.set("activity.queue", {
			value: JSON.stringify(
				Array.from({ length: 2_000 }, (_, i) => ({ ...list[0], id: `x${i}` })),
			),
			version: 99,
		});
		await s.step({ index: 2 }, usage({ index: 2 }));
		expect(await s.claude.queued()).toBe(2_000);
		// neod hears how many reports there was no room for
		s.neod.away = false;
		await pass(s.pc, 120_000);
		await s.turn();
		await s.turn();
		expect(s.neod.dropped).toBe(1);
	});
});

describe("commits made in one second", () => {
	const SECOND = START + 10_000;

	/** A made-up repository that the mod's `git` really runs in. Times are set per commit. */
	function repository() {
		const dir = mkdtempSync(join(tmpdir(), "neo-activity-second-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: dir,
			GIT_CONFIG_NOSYSTEM: "1",
		};
		const git = (args: string[], written = SECOND, committed = written) =>
			execFileSync("git", args, {
				cwd: dir,
				env: {
					...env,
					GIT_AUTHOR_DATE: new Date(written).toISOString(),
					GIT_COMMITTER_DATE: new Date(committed).toISOString(),
				},
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
		git(["init", "-q", "-b", "main"]);
		git(["config", "user.email", EMAIL]);
		git(["config", "user.name", "User"]);
		const commit = (subject: string, file = subject, written = SECOND) => {
			writeFileSync(join(dir, file), `${subject}\n`, { flag: "a" });
			git(["add", file], written);
			git(["commit", "-q", "-m", subject], written);
			return git(["rev-parse", "HEAD"]).trim();
		};
		const reported = () =>
			session(YES, {
				repo: { root: dir, remote: REMOTE },
				root: dir,
				git: (argv) => {
					try {
						return {
							exitCode: 0,
							stdout: execFileSync(argv[0] as string, argv.slice(1), {
								cwd: dir,
								env,
								encoding: "utf8",
								stdio: ["ignore", "pipe", "ignore"],
							}),
						};
					} catch (error) {
						return {
							exitCode: (error as { status?: number }).status ?? 1,
							stdout: "",
						};
					}
				},
			});
		return { dir, git, commit, reported };
	}
	type Session = Awaited<ReturnType<typeof session>>;
	const places = (s: Session, from = 0) =>
		s
			.of("commit")
			.slice(from)
			.map((c) => [c.subject, c.nth]);
	const again = async (s: Session) => {
		await pass(s.pc, 60_000);
		await s.turn();
		await s.turn();
	};

	it("four of them are four, and a rebase keeps each one's place", async () => {
		const r = repository();
		r.commit("base", "base", START - HOUR);
		r.git(["branch", "later"]);
		for (const n of [1, 2, 3, 4]) r.commit(`step ${n}`);
		const s = await r.reported();
		await s.turn();
		await s.turn();
		const first = [
			["step 1", 0],
			["step 2", 1],
			["step 3", 2],
			["step 4", 3],
		];
		expect(places(s)).toEqual(first);
		r.git(["checkout", "-q", "later"]);
		r.commit("elsewhere", "elsewhere", SECOND + 2_000);
		r.git(["checkout", "-q", "main"]);
		r.git(["rebase", "-q", "later"], SECOND, SECOND + 5_000);
		await again(s);
		expect(places(s, 5)).toEqual(first);
	});

	it("with one subject for all, in one line of history, each still counts", async () => {
		const r = repository();
		for (let i = 0; i < 3; i++) r.commit("wip");
		const s = await r.reported();
		await s.turn();
		await s.turn();
		expect(places(s)).toEqual([
			["wip", 0],
			["wip", 1],
			["wip", 2],
		]);
		// a copy of the whole line that is left beside it takes the same places
		r.git(["branch", "backup"]);
		r.git(["rebase", "-q", "--root", "--force-rebase"], SECOND, SECOND + 5_000);
		await again(s);
		expect(places(s, 3)).toEqual([
			["wip", 0],
			["wip", 1],
			["wip", 2],
		]);
	});

	it("a copy of one of them on another branch takes the place of its original", async () => {
		const r = repository();
		r.commit("base", "base", START - HOUR);
		r.git(["branch", "other"]);
		for (const n of [1, 2, 3]) r.commit(`step ${n}`);
		const s = await r.reported();
		await s.turn();
		await s.turn();
		r.git(["checkout", "-q", "other"]);
		r.git(["cherry-pick", "main"], SECOND, SECOND + 5_000);
		await again(s);
		expect(places(s, 3)).toEqual([["step 3", 2]]);
	});

	it("one that shows up later never takes the place of one already reported", async () => {
		const r = repository();
		r.commit("base", "base", START - HOUR);
		r.git(["branch", "other"]);
		r.commit("here");
		const s = await r.reported();
		await s.turn();
		await s.turn();
		r.git(["checkout", "-q", "other"]);
		r.commit("there");
		await again(s);
		expect(places(s)).toEqual([
			["here", 0],
			["there", 1],
		]);
	});
});

describe("git is run so that a repository starts nothing", () => {
	it("a repository whose config sets fsmonitor and showSignature starts nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-activity-git-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: dir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_DATE: new Date(START + 10_000).toISOString(),
			GIT_COMMITTER_DATE: new Date(START + 10_000).toISOString(),
		};
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
		const marker = join(dir, "ran");
		const trap = join(dir, "trap.sh");
		writeFileSync(trap, `#!/bin/sh\ntouch '${marker}'\n`);
		chmodSync(trap, 0o755);
		git("init", "-q", "-b", "main");
		git("config", "user.email", EMAIL);
		git("config", "user.name", "User");
		writeFileSync(join(dir, "beds.txt"), "one\ntwo\n");
		git("add", "beds.txt");
		git("commit", "-q", "-m", SUBJECT);
		git("config", "core.fsmonitor", trap);
		git("config", "log.showSignature", "true");
		git("config", "gpg.program", trap);
		git("config", "diff.external", trap);
		const s = await session(YES, {
			repo: { root: dir, remote: REMOTE },
			root: dir,
			git: (argv) => {
				try {
					return {
						exitCode: 0,
						stdout: execFileSync(argv[0] as string, argv.slice(1), {
							cwd: dir,
							env,
							encoding: "utf8",
						}),
					};
				} catch {
					return { exitCode: 1, stdout: "" };
				}
			},
		});
		await s.turn();
		expect(s.of("commit")).toEqual([
			expect.objectContaining({
				subject: SUBJECT,
				branch: "main",
				added: 2,
				removed: 0,
				files: 1,
			}),
		]);
		expect(existsSync(marker)).toBe(false);
	});
});
