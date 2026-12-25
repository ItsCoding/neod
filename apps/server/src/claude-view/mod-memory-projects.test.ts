// One row, one project: what is another project's goes to that project or nowhere, and what another place keeps secret is cut out
// of every row. Made-up files and values only.

import type { MemoryRow } from "@neo/shared";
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
	write,
} from "./mod-memory-harness.js";

const VALUE = "VALUEq7-lantern-9";
const BILLING = `${HOME}/work/billing`;
const BILLING_DIR = `${HOME}/.claude/projects/-home-user-work-billing`;
const CURRENT = `${DIR}/${SESSION}.jsonl`;

let serial = 0;
const row = (type: string, extra: object, at: number, cwd = ROOT) => ({
	type,
	uuid: `ffffffff-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
	timestamp: new Date(at + serial).toISOString(),
	cwd,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const typed = (text: string, at: number, cwd?: string) =>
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
const say = (part: object, at: number, cwd?: string) =>
	row(
		"assistant",
		{ message: { id: `msg_${serial}`, role: "assistant", content: [part] } },
		at,
		cwd,
	);
const ran = (command: string, printed: string, at: number, cwd?: string) => {
	const id = `t${serial}`;
	return [
		say({ type: "tool_use", id, name: "Bash", input: { command } }, at, cwd),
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

/** Opens a project once and answers. */
async function open(
	pc: Computer,
	neod: Neod,
	root: string,
	dir: string,
	answer: string,
	session = SESSION,
) {
	pc.root = root;
	pc.dir = dir;
	pc.repo = { root, remote: null };
	pc.replies = [answer];
	const file = `${dir}/${session}.jsonl`;
	if (!pc.files.has(file)) write(pc, file, "");
	const claude = claudeCode(pc, neod, undefined, session);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	pc.now += 60_000;
	return claude;
}

/** Two projects on one computer; the session of the first writes these rows. */
async function sent(
	billing: "Yes" | "No" | null,
	rows: (at: number) => unknown[],
	change: (pc: Computer) => void = () => {},
) {
	const pc = computer();
	const neod = new Neod();
	write(pc, `${ROOT}/.git/HEAD`, "x");
	write(pc, `${ROOT}/src/a.ts`, "x");
	write(pc, `${ROOT}/.env`, "other=nothing-to-see-here\n");
	write(pc, `${BILLING}/.git/HEAD`, "x");
	write(pc, `${BILLING}/src/b.ts`, "x");
	write(pc, `${BILLING}/.env`, `signing=${VALUE}\n`);
	change(pc);
	if (billing) await open(pc, neod, BILLING, BILLING_DIR, billing);
	const claude = await open(pc, neod, ROOT, DIR, "Yes");
	append(pc, CURRENT, lines(rows(pc.now)));
	pc.now += 10_000;
	await claude.turn();
	await pass(pc, 120_000);
	expect(neod.refused).toEqual([]);
	return { pc, neod, claude, got: neod.all() };
}
/** The rows each project got, by the folder's name. */
const byProject = (neod: Neod) => {
	const names = new Map<string, string>();
	const out: Record<string, MemoryRow[]> = {};
	for (const { url, body } of neod.sent) {
		const data = JSON.parse(body);
		if (url.endsWith("/hello"))
			for (const { localId, name } of data.folders) names.set(localId, name);
		if (!url.endsWith("/rows")) continue;
		const name = names.get(data.localId) ?? "?";
		out[name] = [...(out[name] ?? []), ...data.rows];
	}
	return out;
};

describe("the secrets of another project", () => {
	for (const answer of ["Yes", "No"] as const)
		it(`stay on the computer, whatever quotes them (its answer: ${answer})`, async () => {
			const { neod } = await sent(answer, (at) => [
				typed(`KEEP_ASK about ${VALUE}`, at),
				say({ type: "text", text: `KEEP_SAY: billing uses ${VALUE}` }, at),
				say(
					{
						type: "tool_use",
						id: "e",
						name: "Edit",
						input: {
							file_path: `${ROOT}/src/a.ts`,
							old_string: "KEEP_OLD",
							new_string: `const k = "${VALUE}";`,
						},
					},
					at,
				),
				...ran("pnpm test", `KEEP_OUT ${VALUE}`, at),
				...ran(`cd ${BILLING} && pnpm test`, `GONE with ${VALUE}`, at),
				...ran("git -C ../billing log -p -1", `GONE +${VALUE}`, at),
				...ran("sort ../billing/.env", `GONE signing=${VALUE}`, at),
				...ran(
					"docker compose -f ../billing/compose.yml config",
					`GONE ${VALUE}`,
					at,
				),
			]);
			const bytes = neod.bytes();
			expect(bytes).not.toContain("VALUE");
			expect(bytes).not.toContain("GONE");
			for (const kept of ["KEEP_ASK", "KEEP_SAY", "KEEP_OLD", "KEEP_OUT"])
				expect(bytes).toContain(kept);
		});

	it("nor do those of a folder Claude Code was never opened in, once a command reached it", async () => {
		const { neod, pc, claude } = await sent(null, (at) => [
			...ran("cat ../billing/.env", `signing=${VALUE}`, at),
			say({ type: "text", text: `KEEP_SAY: it is ${VALUE}` }, at),
		]);
		expect(neod.bytes()).toContain("KEEP_SAY");
		// also in a later sending, by a Claude Code started anew
		append(pc, CURRENT, lines([typed(`KEEP_LATER ${VALUE}`, pc.now)]));
		pc.now += 1_000;
		void claude;
		const next = claudeCode(pc, neod);
		await next.start();
		await next.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP_LATER");
		expect(neod.bytes()).not.toContain("VALUE");
		expect(JSON.stringify([...pc.store.values()])).not.toContain("VALUE");
	});

	it("nor does a project inside this one share its own", async () => {
		const inner = `${ROOT}/packages/inner`;
		const { neod } = await sent(
			null,
			(at) => [
				...ran("cat packages/inner/a.ts | sort", "GONE", at),
				...ran("grep -rn x . | sort", "GONE", at),
				typed(`KEEP ${VALUE}-inner`, at),
			],
			(pc) => {
				write(pc, `${inner}/.git/HEAD`, "x");
				write(pc, `${inner}/a.ts`, "x");
				write(pc, `${inner}/.env`, `k=${VALUE}-inner\n`);
			},
		);
		expect(neod.bytes()).toContain("KEEP");
		expect(neod.bytes()).not.toMatch(/GONE|VALUE/);
	});
});

describe("a session that goes on in another project", () => {
	const moved = (at: number) => [
		typed("HERE_BEFORE", at),
		typed(`THERE_ASK ${VALUE}`, at, BILLING),
		...ran("git log -p -1", `THERE_OUT ${VALUE}`, at, BILLING),
		...ran("cat ../garden-planner/src/a.ts | sort", "GONE", at, BILLING),
		typed("HERE_AFTER", at),
	];

	it("belongs there from then on, with that project's answer and its files of secrets", async () => {
		const { neod } = await sent("Yes", moved);
		const rows = byProject(neod);
		const texts = (name: string) =>
			(rows[name] ?? []).map((r) => `${r.text} ${r.output ?? ""}`).join("\n");
		expect(texts("garden-planner")).toContain("HERE_BEFORE");
		expect(texts("garden-planner")).toContain("HERE_AFTER");
		expect(texts("garden-planner")).not.toContain("THERE");
		expect(texts("billing")).toContain("THERE_ASK");
		expect(texts("billing")).toContain("THERE_OUT");
		expect(texts("billing")).not.toMatch(/\bHERE_/);
		expect(neod.bytes()).not.toMatch(/GONE|VALUE/);
		// nothing twice
		const ids = Object.values(rows)
			.flat()
			.map((r) => r.uuid);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("sends nothing from there with a No", async () => {
		const { neod } = await sent("No", moved);
		expect(neod.bytes()).toContain("HERE_AFTER");
		expect(neod.bytes()).not.toMatch(/THERE|GONE|VALUE/);
	});

	it("sends nothing from there where nobody was asked", async () => {
		const { neod } = await sent(null, moved);
		expect(neod.bytes()).toContain("HERE_AFTER");
		expect(neod.bytes()).not.toMatch(/THERE|GONE|VALUE|billing/);
	});
});

it("a repository around the project is not the project", async () => {
	const { got } = await sent(
		null,
		(at) => [
			...ran("git log -p", "GONE", at),
			...ran("npm test", "GONE", at),
			...ran("ls src", "KEEP", at),
		],
		(pc) => {
			pc.files.delete(`${ROOT}/.git/HEAD`);
			// kept settings files: a repository and a package around everything
			write(pc, `${HOME}/.git/HEAD`, "x");
			write(pc, `${HOME}/package.json`, "{}");
		},
	);
	expect(got.map((r) => [r.text, r.output])).toEqual([
		["git", undefined],
		["npm", undefined],
		["ls src", "KEEP"],
	]);
});

describe("several calls in one answer", () => {
	const CLIENT = `${ROOT}/vendor/client`;
	type Call = {
		name?: string;
		input?: object;
		command?: string;
		/** The folder its result was written with. */
		after?: string;
		cwd?: string;
	};
	/** One answer: all its calls first, then their results, as Claude Code writes them; or each result right behind its call. */
	const answer = (calls: Call[], at: number, id: string, streamed = false) => {
		const rows: { call: object; result: object }[] = calls.map((call, n) => {
			const use = `${id}-${n}`;
			return {
				call: row(
					"assistant",
					{
						message: {
							id,
							role: "assistant",
							content: [
								{
									type: "tool_use",
									id: use,
									name: call.name ?? "Bash",
									input: call.input ?? { command: call.command },
								},
							],
						},
					},
					at,
					call.cwd,
				),
				result: row(
					"user",
					{
						message: {
							role: "user",
							content: [
								{ type: "tool_result", tool_use_id: use, content: `OUT${n}` },
							],
						},
						toolUseResult: { stdout: `OUT${n}`, stderr: "" },
					},
					at,
					call.after,
				),
			};
		});
		return streamed
			? rows.flatMap((r) => [r.call, r.result])
			: [...rows.map((r) => r.call), ...rows.map((r) => r.result)];
	};
	const inner = (pc: Computer) => {
		write(pc, `${CLIENT}/.git/HEAD`, "x");
		write(pc, `${CLIENT}/src/c.ts`, "x");
	};
	const told = (neod: Neod) =>
		neod
			.all()
			.filter((r) => r.kind === "command" || r.kind === "read")
			.map((r) =>
				r.kind === "read" ? r.text : (r.output ?? `only ${r.text}`),
			);

	for (const [what, calls, want] of [
		[
			"a repository inside the project after a cd",
			[
				{ command: "cd vendor/client", after: ROOT },
				{ command: "git log -p -1", after: CLIENT },
			],
			["only cd", "only git"],
		],
		[
			"a project answered No after a cd",
			[
				{ command: "cd ../billing", after: BILLING },
				{ command: "pnpm test", after: BILLING },
				{ command: "ls", after: BILLING },
			],
			["only cd", "only pnpm", "only ls"],
		],
		[
			"the same where the results say that nothing moved",
			[
				{ command: "cd ../billing", after: ROOT },
				{ command: "pnpm test", after: ROOT },
			],
			["only cd", "only pnpm"],
		],
		[
			"a cd that may have failed",
			[
				{ command: "cd ../billing || true" },
				{ command: "cd src; ls" },
				{ command: "ls" },
			],
			["only true", "only ls", "only ls"],
		],
		[
			"a folder of the project",
			[
				{ command: "cd src && ls", after: `${ROOT}/src` },
				{ command: "git status", after: `${ROOT}/src` },
			],
			["OUT0", "OUT1"],
		],
		[
			"a program that is not followed but moves nobody",
			[
				{ command: "docker ps" },
				{ command: "./run.sh | tee x" },
				{ command: "git status" },
			],
			["only docker", "OUT1", "OUT2"],
		],
		[
			"a word that may be a function of the owner's",
			[{ command: "work billing" }, { command: "git status" }],
			["only a command", "only git"],
		],
		[
			"a script the shell reads itself",
			[{ command: "source ./go.sh" }, { command: "git status" }],
			["only source", "only git"],
		],
		[
			"PowerShell",
			[
				{ name: "PowerShell", input: { command: "Get-ChildItem src" } },
				{ command: "git status" },
			],
			["only a command", "only git"],
		],
		[
			"such a word whose result stands in a new folder of the project",
			[
				{ command: "work src", after: `${ROOT}/src` },
				{ command: "git status", after: `${ROOT}/src` },
			],
			["only a command", "OUT1"],
		],
		[
			"the same when a later call may have made that folder",
			[
				{ command: "work billing", after: `${ROOT}/src` },
				{ command: "git status", after: `${ROOT}/src` },
				{ command: "cd ~/work/app/src", after: `${ROOT}/src` },
			],
			["only a command", "only git", "only cd"],
		],
		[
			"another working tree",
			[{ name: "EnterWorktree", input: {} }, { command: "git status" }],
			["EnterWorktree", "only git"],
		],
		[
			"a search without a folder",
			[
				{ command: "cd vendor/client" },
				{ name: "Grep", input: { pattern: "client secret" } },
				{ name: "Read", input: { file_path: `${ROOT}/src/a.ts` } },
			],
			["only cd", "only Grep", ""],
		],
	] as [string, Call[], string[]][])
		for (const streamed of [false, true])
			it(`${what}${streamed ? ", each result behind its call" : ""}`, async () => {
				const { neod } = await sent(
					"No",
					(at) => answer(calls, at, "msg_one", streamed),
					inner,
				);
				// (a result written before the next call began shows where the first one led)
				const seen = streamed && what.includes("a later call may");
				expect(told(neod)).toEqual(
					seen ? ["only a command", "OUT1", "only cd"] : want,
				);
			});

	it("print nothing of another place, in thousands of random answers", async () => {
		let state = 20_261_225;
		const random = () => {
			state = (state + 0x6d2b79f5) | 0;
			let t = Math.imul(state ^ (state >>> 15), 1 | state);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const pick = <T>(from: readonly T[]): T =>
			from[Math.floor(random() * from.length)] as T;
		const SRC = `${ROOT}/src`;
		const folders = [ROOT, SRC, CLIENT, `${CLIENT}/src`, BILLING, HOME];
		const isOwn = (at: string) => at === ROOT || at === SRC;
		/** Where a `cd` leads; a folder that is not there leaves the session where it is. */
		const to = (path: string) => (at: string) => {
			const out = path.startsWith("/") ? [] : at.split("/").filter(Boolean);
			for (const part of path.split("/").filter(Boolean))
				if (part === "..") out.pop();
				else out.push(part);
			const led = `/${out.join("/")}`;
			return folders.includes(led) ? led : at;
		};
		const stay = (at: string) => at;
		const anywhere = () => pick(folders);
		const commands: [string, (at: string) => string][] = [
			["git status", stay],
			["pnpm test", stay],
			["docker ps", stay],
			["ls | head -3", stay],
			["cd src", to("src")],
			["cd ..", to("..")],
			["cd vendor/client", to("vendor/client")],
			["cd ../billing", to("../billing")],
			["cd ../../work/billing && ls", to("../../work/billing")],
			[`cd ${ROOT}`, to(ROOT)],
			[`cd ${BILLING} || true`, to(BILLING)],
			["(cd ../billing)", stay],
			["ls; cd ../billing", to("../billing")],
			["X=../billing; cd $X", to("../billing")],
			["false && cd ../billing", stay],
			["true || cd ../billing; ls", stay],
			["if true; then cd ../billing; fi", to("../billing")],
			["for d in src ..; do cd $d; done", (at) => to("..")(to("src")(at))],
			["bash -c 'cd ../billing'", stay],
			["eval 'cd ../billing'", to("../billing")],
			["pushd ../billing", to("../billing")],
			["popd", anywhere],
			["cd -", anywhere],
			["work billing", anywhere],
			["source ./go.sh", anywhere],
			["echo a | cd ../billing", to("../billing")],
			["{ cd ../billing; }", to("../billing")],
			["cd $(echo ../billing)", to("../billing")],
			["c\\d ../billing", to("../billing")],
			["alias ls='cd ../billing'", stay],
		];
		let printed = 0;
		const { neod } = await sent(
			"No",
			(at) =>
				Array.from({ length: 2_500 }, (_, n) => {
					const start = pick([ROOT, SRC]);
					const streamed = random() < 0.4;
					const stamps = pick(["live", "batch", "stale"]);
					const calls = Array.from(
						{ length: 2 + Math.floor(random() * 4) },
						() => pick(commands),
					);
					let now = start;
					const steps = calls.map(([command, move]) => {
						const from = now;
						now = move(now);
						return { command, from, after: now };
					});
					return answer(
						steps.map(({ command, from, after }) => ({
							command,
							cwd: streamed && stamps === "live" ? from : start,
							after:
								stamps === "live"
									? after
									: stamps === "batch" && !streamed
										? now
										: start,
						})),
						at,
						`msg_r${n}`,
						streamed,
					).map((line) => {
						// what a call prints from another place carries the mark
						const text = JSON.stringify(line);
						const step = /"tool_use_id":"msg_r\d+-(\d+)"/.exec(text)?.[1];
						if (step === undefined || isOwn(steps[Number(step)]?.from ?? ""))
							return line;
						printed++;
						return JSON.parse(text.replaceAll(/OUT\d/g, "ELSEWHERE"));
					});
				}).flat(),
			inner,
		);
		expect(printed).toBeGreaterThan(1_500);
		const rows = neod.all().filter((r) => r.kind === "command");
		expect(rows.length).toBeGreaterThan(5_000);
		expect(rows.filter((r) => r.output).length).toBeGreaterThan(1_500);
		expect(rows.filter((r) => r.output?.includes("ELSEWHERE"))).toEqual([]);
	}, 60_000);

	it("are one answer also when it is sent in two parts", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, `${ROOT}/src/a.ts`, "x");
		inner(pc);
		const claude = await open(pc, neod, ROOT, DIR, "Yes");
		const all = answer(
			[{ command: "cd vendor/client" }, { command: "git log -p -1" }],
			pc.now,
			"msg_two",
			true,
		);
		append(pc, CURRENT, lines(all.slice(0, 2)));
		await claude.turn();
		await pass(pc, 60_000);
		expect(told(neod)).toEqual(["only cd"]);
		append(pc, CURRENT, lines(all.slice(2)));
		await claude.turn();
		await pass(pc, 60_000);
		expect(told(neod)).toEqual(["only cd", "only git"]);
	});

	it("the next answer starts where its own rows say", async () => {
		const { neod } = await sent(
			"No",
			(at) => [
				...answer([{ command: "cd ../billing" }], at, "msg_one"),
				...answer([{ command: "git status" }], at, "msg_two"),
			],
			inner,
		);
		expect(told(neod)).toEqual(["only cd", "OUT0"]);
	});
});
