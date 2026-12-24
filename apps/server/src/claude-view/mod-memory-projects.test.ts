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
