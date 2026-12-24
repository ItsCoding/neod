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
const UNCHECKED = "[neod: output left out";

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
				"gh api repos/o/r/pulls/1/files",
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

	for (const [why, change] of [
		[
			"cannot be read",
			(pc: Computer) => {
				write(pc, `${ROOT}/prod.env`, "K=unread");
				pc.unreadable.add(`${ROOT}/prod.env`);
			},
		],
		[
			"is too large",
			(pc: Computer) =>
				write(pc, `${ROOT}/big.tfstate`, "x".repeat(300 * 1024)),
		],
	] as const)
		it(`hold back what commands printed when one of them ${why}`, async () => {
			const { neod, got } = await sent(
				[
					typed("KEEP_ASK"),
					...ran("pnpm test", "PRINTED-BY-THE-TEST"),
					...ran("cd src && ls", "KEEP_LIST"),
					...ran("git status", "KEEP_STATUS"),
				],
				change,
			);
			expect(neod.bytes()).not.toContain("PRINTED-BY-THE-TEST");
			expect(outputs(got)[0]).toContain(UNCHECKED);
			expect(outputs(got).slice(1)).toEqual(["KEEP_LIST", "KEEP_STATUS"]);
			expect(neod.bytes()).toContain("KEEP_ASK");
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
		console.log(
			`20 MB with 50 files of secrets: ${Math.round(performance.now() - before)} ms in all`,
		);
	}, 120_000);
});
