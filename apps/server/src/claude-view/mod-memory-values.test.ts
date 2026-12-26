// What the project's files of secrets hold never leaves the computer, whatever brought it into the conversation: the mod
// reads them there and cuts by value. Made-up files and values only; no value has a shape or a name that gives it away.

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
	START,
	write,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;
const VALUE = "VALUEq7-lantern-9";

let serial = 0;
const row = (type: string, extra: object, at = START + 30_000) => ({
	type,
	uuid: `eeeeeeee-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
	timestamp: new Date(at + serial).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const typed = (text: string, at?: number) =>
	row(
		"user",
		{
			origin: { kind: "human" },
			promptSource: "typed",
			message: { role: "user", content: text },
		},
		at,
	);
const say = (part: object, at?: number) =>
	row(
		"assistant",
		{ message: { id: `msg_${serial}`, role: "assistant", content: [part] } },
		at,
	);
const ran = (command: string, printed: string, at?: number) => {
	const id = `t${serial}`;
	return [
		say({ type: "tool_use", id, name: "Bash", input: { command } }, at),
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
		),
	];
};
const lines = (rows: unknown[]) =>
	rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** A project answered Yes with a `.env`, whose session holds these rows. */
async function sent(
	rows: unknown[],
	change: (pc: Computer) => void = () => {},
) {
	const pc = computer();
	write(pc, `${ROOT}/.env`, `SOMETHING=${VALUE}\nDEBUG=true\n`);
	write(pc, `${ROOT}/src/a.ts`, "x");
	write(pc, CURRENT, lines(rows), START);
	change(pc);
	pc.replies = ["Yes"];
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	expect(neod.refused).toEqual([]);
	return { pc, neod, claude, got: neod.all() };
}
const outputs = (got: MemoryRow[]) =>
	got.filter((r) => r.kind === "command").map((r) => r.output);

describe("values of the project's files of secrets", () => {
	it("leave in no row, whatever brought them", async () => {
		const { neod, got, pc } = await sent([
			typed(`why does ${VALUE} not work? KEEP_ASK`),
			say({ type: "text", text: `because ${VALUE} is old, KEEP_SAY` }),
			...ran("git diff | tail -n 3", `+SOMETHING=${VALUE}\n KEEP_ONE`),
			...ran("pnpm test", `KEEP_TWO\nconnecting with ${VALUE}`),
			...ran(
				"gh pr view 1 --json files",
				`[{"patch":"@@\\n+X ${VALUE}","k":"KEEP_THREE"}]`,
			),
			...ran("./src/search.sh KEY", `KEEP_FOUR\n${VALUE}`),
			...ran("base64 src/a.ts", Buffer.from(`${VALUE}\n`).toString("base64")),
			...ran(`curl -s 'https://api.example.com/?k=${VALUE}'`, "KEEP_FIVE"),
			say({
				type: "tool_use",
				id: "edit",
				name: "Edit",
				input: {
					file_path: `${ROOT}/src/a.ts`,
					old_string: "KEEP_OLD",
					new_string: `const k = "${VALUE}";`,
				},
			}),
		]);
		expect(neod.bytes()).not.toContain("VALUE");
		expect(neod.bytes()).not.toContain(
			Buffer.from(VALUE).toString("base64").slice(0, 16),
		);
		for (const kept of [
			"KEEP_ASK",
			"KEEP_SAY",
			"KEEP_ONE",
			"KEEP_TWO",
			"KEEP_THREE",
			"KEEP_FOUR",
			"KEEP_FIVE",
			"KEEP_OLD",
		])
			expect(neod.bytes()).toContain(kept);
		expect(got.length).toBeGreaterThan(8);
		// nothing of them stays on the computer either
		const kept = JSON.stringify([...pc.store.values()]) + pc.logs.join("\n");
		expect(kept).not.toContain("VALUE");
	});

	it("of a file that is there no more lose their value where a name in capitals stands", async () => {
		const { neod } = await sent([
			...ran(
				"git log -p -2",
				"@@ -1 +1 @@\n-INTERNAL_HOST=OLDSECRET-gone\n SIGNING_KEY: OLDSECRET-2",
			),
		]);
		expect(neod.bytes()).not.toContain("OLDSECRET");
		expect(neod.bytes()).toContain("INTERNAL_HOST=[secret removed");
	});

	it("are read of the other working trees of the repository too", async () => {
		const other = `${HOME}/work/garden-planner-fix`;
		const { neod } = await sent(
			[...ran("pnpm test", "KEEP with VALUE-of-the-other-tree-41")],
			(pc) => {
				write(pc, `${ROOT}/.git/worktrees/fix/gitdir`, `${other}/.git\n`);
				write(pc, `${other}/.env`, "K=VALUE-of-the-other-tree-41\n");
			},
		);
		expect(neod.bytes()).not.toContain("VALUE");
		expect(neod.bytes()).toContain("KEEP with");
	});

	it("are read through a link to a file of secrets outside the project", async () => {
		const { neod } = await sent(
			[...ran("pnpm test", "KEEP with VALUE-behind-a-link-42")],
			(pc) => {
				write(pc, `${HOME}/secrets-store/app.env`, "K=VALUE-behind-a-link-42");
				pc.links.set(`${ROOT}/local.env`, `${HOME}/secrets-store/app.env`);
			},
		);
		expect(neod.bytes()).not.toContain("VALUE");
		expect(neod.bytes()).toContain("KEEP with");
	});

	it("are read anew for every sending", async () => {
		const { pc, neod, claude } = await sent([typed("KEEP_FIRST")]);
		write(pc, `${ROOT}/.env`, "SOMETHING=VALUE-written-later-43\n");
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([typed("KEEP_LATER VALUE-written-later-43", pc.now)]),
		);
		await claude.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP_LATER");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	for (const [why, change, repair] of [
		[
			"is refused",
			(pc: Computer) => {
				write(pc, `${ROOT}/.env.local`, `K=${VALUE}-refused`);
				pc.unreadable.add(`${ROOT}/.env.local`);
			},
			(pc: Computer) => pc.unreadable.clear(),
		],
		[
			"is larger than is read",
			(pc: Computer) =>
				write(pc, `${ROOT}/.env.local`, `#${"x".repeat(3_000_000)}\n`),
			(pc: Computer) => write(pc, `${ROOT}/.env.local`, "A=1\n"),
		],
	] as const)
		it(`hold back everything of the project while a .env ${why}, and say so once`, async () => {
			const { pc, neod, got, claude } = await sent(
				[
					typed(`KEEP_ASK ${VALUE}-refused`),
					say({ type: "text", text: "KEEP_SAY" }),
					...ran("pnpm test", `KEEP_OUT ${VALUE}-refused`),
				],
				change,
			);
			expect(got).toEqual([]);
			expect(neod.paths()).not.toContain("rows");
			await claude.turn();
			const said = pc.logs.filter((l) => l.includes("cannot be read"));
			expect(said).toHaveLength(1);
			expect(said[0]).toContain(".env.local");
			// it goes on by itself, and nothing was lost
			repair(pc);
			await claude.turn();
			await pass(pc, 120_000);
			for (const kept of ["KEEP_ASK", "KEEP_SAY", "KEEP_OUT"])
				expect(neod.bytes()).toContain(kept);
			expect(neod.bytes()).not.toContain("VALUE");
		});

	it("of one project held back do not hold up another", async () => {
		const other = `${HOME}/work/other`;
		const pc = computer();
		const neod = new Neod();
		pc.root = other;
		pc.dir = `${HOME}/.claude/projects/other`;
		pc.replies = ["Yes"];
		write(pc, `${pc.dir}/${SESSION}.jsonl`, "");
		const first = claudeCode(pc, neod);
		await first.start();
		await pass(pc, 120_000);
		write(pc, `${other}/.env`, "K=unread");
		pc.unreadable.add(`${other}/.env`);
		append(
			pc,
			`${pc.dir}/${SESSION}.jsonl`,
			lines([{ ...typed("HELD", pc.now), cwd: other }]),
		);
		pc.root = ROOT;
		pc.dir = DIR;
		pc.replies = ["Yes"];
		write(pc, CURRENT, lines([typed("KEEP_THIS", pc.now + 60_000)]), pc.now);
		const second = claudeCode(pc, neod);
		await second.start();
		await second.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP_THIS");
		expect(neod.bytes()).not.toContain("HELD");
	});

	const many = (pc: Computer) => {
		for (let i = 0; i < 300; i++) write(pc, `${ROOT}/testdata/c${i}.pem`, "x");
	};
	for (const [what, change] of [
		[
			"a talk named .key",
			(pc: Computer) =>
				write(pc, `${ROOT}/docs/talk.key`, "x".repeat(1_000_000)),
		],
		[
			"a large state file",
			(pc: Computer) =>
				write(pc, `${ROOT}/big.tfstate`, "x".repeat(300 * 1024)),
		],
		["many certificates", many],
		[
			"a virtual environment named env",
			(pc: Computer) => {
				write(pc, `${ROOT}/env/pyvenv.cfg`, "x");
				write(pc, `${ROOT}/env/lib/certifi/cacert.pem`, "x\n".repeat(150_000));
			},
		],
		[
			"a virtual environment named .env",
			(pc: Computer) => {
				pc.files.delete(`${ROOT}/.env`);
				write(pc, `${ROOT}/.env/pyvenv.cfg`, "x");
				write(pc, `${ROOT}/.env/lib/a.py`, "x");
			},
		],
		[
			"a link named .env that leads nowhere",
			(pc: Computer) => {
				pc.files.delete(`${ROOT}/.env`);
				pc.links.set(`${ROOT}/.env`, `${HOME}/gone/.env`);
			},
		],
		[
			"a key that cannot be read",
			(pc: Computer) => {
				write(pc, `${ROOT}/certs/server.key`, "x");
				pc.unreadable.add(`${ROOT}/certs/server.key`);
			},
		],
	] as const)
		it(`one odd file does not end the memory: ${what}`, async () => {
			const { neod, got } = await sent(
				[
					typed("KEEP_ASK"),
					...ran("pnpm test", "KEEP_PRINTED"),
					...ran("git status", "KEEP_STATUS"),
					...ran("base64 big.tfstate", "x"),
					...ran("base64 certs/server.key", "x"),
				],
				change,
			);
			expect(outputs(got).slice(0, 2)).toEqual(["KEEP_PRINTED", "KEEP_STATUS"]);
			expect(outputs(got).slice(2)).toEqual([undefined, undefined]);
			expect(neod.bytes()).toContain("KEEP_ASK");
		});

	it(".env files are read first when there are too many", async () => {
		const { neod } = await sent([typed(`KEEP ${VALUE}-last`)], (pc) => {
			many(pc);
			write(pc, `${ROOT}/zz/deep/.env`, `K=${VALUE}-last\n`);
		});
		expect(neod.bytes()).toContain("KEEP");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("are found in what PowerShell writes, in Cloudflare's file, in settings files and behind a linked folder", async () => {
		const wide = (text: string) => {
			const bytes = new Uint8Array(2 + text.length * 2);
			bytes.set([0xff, 0xfe]);
			for (let i = 0; i < text.length; i++)
				bytes[2 + i * 2] = text.charCodeAt(i);
			return bytes;
		};
		const { neod } = await sent(
			[
				...[1, 2, 3, 4, 5, 6].map((n) => typed(`KEEP_${n} ${VALUE}-${n}n`)),
				typed("KEEP_7 OTHER-VALUE-w8-harbour"),
			],
			(pc) => {
				pc.files.set(`${ROOT}/.env`, {
					bytes: wide(`K=${VALUE}-1n\r\n`),
					mtimeMs: START,
				});
				write(pc, `${ROOT}/.dev.vars`, `k=${VALUE}-2n\n`);
				write(
					pc,
					`${ROOT}/docker-compose.yml`,
					`services:\n  a:\n    environment:\n      DB_PASSWORD: ${VALUE}-3n\n`,
				);
				write(pc, `${HOME}/shared-config/app.env`, `k=${VALUE}-4n\n`);
				pc.links.set(`${ROOT}/config`, `${HOME}/shared-config`);
				write(pc, `${ROOT}/build/.env`, `k=${VALUE}-5n\n`);
				write(
					pc,
					`${ROOT}/appsettings.Development.json`,
					`{"ApiKey":"${VALUE}-6n"}`,
				);
				// a disk that was full, an editor that failed: a zero byte in it
				write(
					pc,
					`${ROOT}/.env.test`,
					`A=1\n\u0000\u0000\nk=OTHER-VALUE-w8-harbour\n`,
				);
			},
		);
		for (let n = 1; n <= 7; n++) expect(neod.bytes()).toContain(`KEEP_${n}`);
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("are cut out of a paste, which is sent with the words around it", async () => {
		const { neod, got } = await sent([
			typed(
				`<pasted_content id="a1">\nKEEP_LOG refused ${VALUE}\n</pasted_content id="a1">\nwhy does the build fail? <task-notification>KEEP_OUT</task-notification>`,
			),
		]);
		expect(got[0]?.text).toContain("KEEP_LOG refused [secret removed");
		expect(got[0]?.text).toContain("why does the build fail?");
		expect(neod.bytes()).not.toContain("VALUE");
		expect(neod.bytes()).not.toContain("KEEP_OUT");
		expect(neod.bytes()).toContain('"title":"why does the build fail?"');
	});

	it("go without the names they stand under, in a message, an answer and code", async () => {
		const { neod } = await sent(
			[
				typed("Please rename AWS_DEFAULT_REGION and SESSION_LIFETIME"),
				say({ type: "text", text: "`DJANGO_SETTINGS_MODULE` is read first." }),
				say({
					type: "tool_use",
					id: "edit",
					name: "Edit",
					input: {
						file_path: `${ROOT}/src/a.ts`,
						old_string: "process.env.MAX_UPLOAD_SIZE_MB",
						new_string: "env('ANTHROPIC_MODEL', process.env.SESSION_LIFETIMES)",
					},
				}),
			],
			(pc) =>
				write(
					pc,
					`${ROOT}/.env`,
					"SESSION_LIFETIME=120\nAWS_DEFAULT_REGION=us-east-1\nMAX_UPLOAD_SIZE_MB=25\nDJANGO_SETTINGS_MODULE=config.settings.v2\nANTHROPIC_MODEL=claude-sonnet-5-6\n",
				),
		);
		for (const kept of [
			"rename AWS_DEFAULT_REGION and SESSION_LIFETIME",
			"`DJANGO_SETTINGS_MODULE` is read first",
			"process.env.MAX_UPLOAD_SIZE_MB",
			"env('ANTHROPIC_MODEL', process.env.SESSION_LIFETIMES)",
		])
			expect(neod.bytes()).toContain(kept);
	});

	it("are found behind a folder with very many files", async () => {
		const { neod, got } = await sent(
			[
				typed(`KEEP_ASK ${VALUE}-far`),
				...ran("pnpm test", `KEEP ${VALUE}-far`),
			],
			(pc) => {
				for (let i = 0; i < 100_005; i++)
					pc.files.set(`${ROOT}/data/f${i}`, {
						bytes: new Uint8Array(),
						mtimeMs: START,
					});
				write(pc, `${ROOT}/services/api/.env`, `K=${VALUE}-far\n`);
				write(
					pc,
					`${ROOT}/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/.env`,
					"K=x-9z-lm\n",
				);
			},
		);
		expect(neod.bytes()).toContain("KEEP_ASK");
		expect(outputs(got)[0]).toContain("KEEP ");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("of a project without an end: the ordinary places are read, of commands only the name goes, and the owner is told", async () => {
		const { pc, neod, got, claude } = await sent(
			[
				typed(`KEEP_ASK ${VALUE}-near`),
				...ran("pnpm test", "HELD_BACK"),
				say({ type: "text", text: "KEEP_SAY" }),
			],
			(pc) => {
				pc.endless = { folder: `${ROOT}/data`, folders: 40 };
				write(pc, `${ROOT}/data/x`, "x");
				write(pc, `${ROOT}/services/api/.env`, `K=${VALUE}-near\n`);
			},
		);
		expect(neod.bytes()).toContain("KEEP_ASK");
		expect(neod.bytes()).toContain("KEEP_SAY");
		expect(neod.bytes()).not.toContain("VALUE");
		expect(neod.bytes()).not.toContain("HELD_BACK");
		expect(got.filter((r) => r.kind === "command")).toMatchObject([
			{ text: "pnpm", outputLeftOut: true },
		]);
		const said = () => pc.logs.filter((l) => l.includes("too large to be"));
		expect(said()).toHaveLength(1);
		const told = () =>
			neod.sent
				.filter((s) => s.url.endsWith("/hello"))
				.map((s) => s.body.includes('"tooLarge":true'));
		expect(told().at(-1)).toBe(true);
		// and when it is smaller again, it goes on by itself
		pc.endless = undefined;
		pc.now += 700_000;
		append(pc, CURRENT, lines(ran("pnpm test", "KEEP_NOW", pc.now)));
		await claude.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP_NOW");
		expect(said()).toHaveLength(1);
		await claude.turn();
		expect(told().at(-1)).toBe(false);
	}, 60_000);

	it.each([
		["in a small vendor folder", ["vendor/lib/a.php"], "vendor/lib/.env"],
		[
			"below a folder with many files",
			[...Array.from({ length: 1_001 }, (_, i) => `data/f${i}`), "data/sub/x"],
			"data/sub/.env",
		],
	])("made between two turns are read, %s", async (_what, files, place) => {
		const { pc, neod, claude } = await sent([typed("FIRST")], (made) => {
			for (const file of files) write(made, `${ROOT}/${file}`, "x");
		});
		write(pc, `${ROOT}/${place}`, "K=OTHERq8-harbour-4\n");
		pc.now += 30_000;
		append(
			pc,
			CURRENT,
			lines([
				typed(`KEEP_ASK OTHERq8-harbour-4`, pc.now),
				...ran("pnpm test", `KEEP_OUT OTHERq8-harbour-4`, pc.now),
			]),
		);
		await claude.turn();
		await pass(pc, 60_000);
		for (const kept of ["KEEP_ASK", "KEEP_OUT"])
			expect(neod.bytes()).toContain(kept);
		expect(neod.bytes()).not.toContain("OTHERq8");
	});

	it("behind a link to a folder that is not wholly seen: of commands only the name goes", async () => {
		const { neod } = await sent(
			[typed("KEEP_ASK"), ...ran("pnpm test", "HELD_BACK")],
			(pc) => {
				pc.endless = { folder: "/srv/settings", folders: 40 };
				write(pc, "/srv/settings/x", "x");
				pc.links.set(`${ROOT}/config`, "/srv/settings");
			},
		);
		expect(neod.bytes()).toContain("KEEP_ASK");
		expect(neod.bytes()).not.toContain("HELD_BACK");
	}, 60_000);

	it("of another project are found in a repository of ordinary size", async () => {
		const other = `${HOME}/work/other`;
		const { neod } = await sent([typed("KEEP")], (pc) => {
			for (let i = 0; i < 4_000; i++)
				pc.files.set(`${other}/src/m${i % 400}/f${i}.ts`, {
					bytes: new Uint8Array(),
					mtimeMs: START,
				});
			write(pc, `${other}/apps/web/deploy/prod/.env`, `K=${VALUE}-other\n`);
			pc.store.set("projects", {
				version: 1,
				value: JSON.stringify({
					b: {
						key: `folder:${other}`,
						name: "other",
						label: "other",
						roots: [other],
						localId: "00000000-0000-4000-8000-00000000000b",
						dirs: [],
						answer: "no",
						older: null,
						revision: 0,
						pending: false,
						described: false,
						since: 0,
						used: 1,
					},
				}),
			});
			write(pc, CURRENT, lines([typed(`KEEP_ASK ${VALUE}-other`)]), START);
		});
		expect(neod.bytes()).toContain("KEEP_ASK");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("are read anew while a long conversation is being sent", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, `${ROOT}/.env`, "K=first-value-7x\n");
		const chunk = "const answer = await compute(first, second);\n".repeat(
			2_000,
		);
		write(
			pc,
			CURRENT,
			lines([
				...Array.from({ length: 60 }, () => ran("pnpm test", chunk)).flat(),
				typed(`KEEP ${VALUE}`),
			]),
			START,
		);
		// a key that is made while the first part is on its way
		neod.onRows = () => {
			pc.now += 20_000;
			write(pc, `${ROOT}/.env`, `K=first-value-7x\nNEW=${VALUE}\n`, pc.now);
		};
		pc.replies = ["Yes"];
		const claude = claudeCode(pc, neod);
		await claude.start();
		await claude.turn();
		await pass(pc, 120_000);
		await claude.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("are read after the rows that show them, also within one sending", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, `${ROOT}/src/a.ts`, "x");
		write(pc, CURRENT, lines([typed("KEEP_FIRST")]), START);
		const helper = `${DIR}/${SESSION}/subagents/agent-a1.jsonl`;
		write(pc, helper, lines([typed("KEEP_EARLY")]), START);
		// a helper makes a key and shows it while the first file is on its way
		let made = false;
		neod.onRows = () => {
			if (made) return;
			made = true;
			pc.now += 2_000;
			write(pc, `${ROOT}/.env.local`, `NEW=${VALUE}-new\n`, pc.now);
			append(pc, helper, lines(ran("pnpm test", `KEEP ${VALUE}-new`, pc.now)));
		};
		pc.replies = ["Yes"];
		const claude = claudeCode(pc, neod);
		await claude.start();
		await claude.turn();
		await pass(pc, 120_000);
		await claude.turn();
		await pass(pc, 120_000);
		expect(neod.bytes()).toContain("KEEP [secret removed");
		expect(neod.bytes()).not.toContain("VALUE");
	});

	it("cost little for a long conversation", async () => {
		const chunk = "const answer = await compute(first, second);\n".repeat(
			2_000,
		);
		const rows = Array.from({ length: 230 }, () => ran("pnpm test", chunk));
		const before = performance.now();
		const { got } = await sent(rows.flat(), (pc) => {
			for (let f = 0; f < 50; f++)
				write(
					pc,
					`${ROOT}/conf/${f}.env`,
					Array.from(
						{ length: 30 },
						(_, k) => `NAME_${f}_${k}=VALUE-${f}-${k}-q7xk2q7xk2`,
					).join("\n"),
				);
		});
		expect(got.length).toBeGreaterThan(200);
		expect(performance.now() - before).toBeLessThan(60_000);
		console.log(
			`20 MB with 50 files of secrets: ${Math.round(performance.now() - before)} ms in all`,
		);
	}, 120_000);
});
