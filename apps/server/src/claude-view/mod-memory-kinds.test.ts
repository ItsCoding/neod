// Every kind of row, part, attachment and tool goes through the one gate, and one that is new gives nothing, or a tool its name.
// The first test fails by itself when a transcript of a newer Claude Code (fixtures/versions) brings a kind nobody has decided on.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_KINDS } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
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

const here = dirname(fileURLToPath(import.meta.url));

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value ?? {}) as Json;

describe("the kinds in Claude Code's own transcripts", () => {
	const files = readdirSync(join(here, "fixtures"), {
		recursive: true,
		encoding: "utf8",
	}).filter((name) => name.endsWith(".jsonl"));
	const rows = files.flatMap((name) =>
		readFileSync(join(here, "fixtures", name), "utf8")
			.split("\n")
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as Json];
				} catch {
					return [];
				}
			}),
	);
	const parts = rows.flatMap((row) => {
		const { content } = object(row.message);
		return Array.isArray(content) ? (content as Json[]) : [];
	});
	const seen: Record<keyof typeof MEMORY_KINDS, unknown[]> = {
		rows: rows.map((row) => row.type),
		parts: parts.map((part) => part.type),
		attachments: rows
			.filter((row) => row.type === "attachment")
			.map((row) => object(row.attachment).type),
		tools: parts
			.filter((part) => part.type === "tool_use")
			.map((part) => part.name),
	};

	it.each(Object.keys(seen) as (keyof typeof seen)[])(
		"are all decided on: %s",
		(kind) => {
			const { told, nothing } = MEMORY_KINDS[kind];
			const known = new Set<unknown>([...told, ...nothing]);
			const found = [...new Set(seen[kind])].filter(
				(name) =>
					typeof name === "string" &&
					!known.has(name) &&
					// made up in the fixtures, for this very case
					name !== "some-future-record-type" &&
					!(kind === "tools" && String(name).startsWith("mcp__")),
			);
			// one here: decide what of it may leave the computer, add it to KINDS in memory-rows.ts, and a row to the tests below
			expect(found).toEqual([]);
			expect(seen[kind].length).toBeGreaterThan(0);
		},
	);
});

let serial = 0;
const row = (type: string, extra: object) => ({
	type,
	uuid: `abababab-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
	timestamp: new Date(START + 30_000 + serial).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
const user = (content: unknown, extra: object = {}) =>
	row("user", { message: { role: "user", content }, ...extra });
const use = (name: string, input: object) => {
	const id = `u${++serial}`;
	return [
		row("assistant", {
			message: {
				id: `m${id}`,
				role: "assistant",
				content: [{ type: "tool_use", id, name, input }],
			},
		}),
		user(
			[
				{
					type: "tool_result",
					tool_use_id: id,
					content: [{ type: "text", text: "GONE-result" }],
				},
			],
			{ toolUseResult: { file: { content: "GONE-content" } } },
		),
	];
};

async function sent(
	rows: unknown[],
	change: (pc: Computer) => void = () => {},
) {
	const pc = computer();
	write(pc, `${ROOT}/src/a.ts`, "x");
	write(pc, `${ROOT}/.env`, "K=x");
	change(pc);
	write(
		pc,
		`${DIR}/${SESSION}.jsonl`,
		rows.map((r) => `${JSON.stringify(r)}\n`).join(""),
		START,
	);
	pc.replies = ["Yes"];
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	expect(neod.refused).toEqual([]);
	return {
		neod,
		got: neod
			.all()
			.map(({ kind, text, file, output }) =>
				[kind, text, file, output].filter((x) => x !== undefined && x !== ""),
			),
	};
}

const OUT = `${HOME}/work/GONE-client`;

/** Each tool with what it was given, and all that may be told of it. */
const TOOLS: readonly (readonly [string, object, unknown[] | null])[] = [
	[
		"Read",
		{ file_path: `${ROOT}/src/a.ts` },
		["read", "~/work/garden-planner/src/a.ts"],
	],
	["Read", { file_path: "src/a.ts" }, ["read", "src/a.ts"]],
	["Read", { file_path: `${OUT}/a.ts` }, ["command", "Read"]],
	["Read", { file_path: "../GONE-client/a.ts" }, ["command", "Read"]],
	["Read", { file_path: "/tmp/claude/GONE.output" }, ["command", "Read"]],
	[
		"Read",
		{ file_path: `${ROOT}/.env` },
		["read", "~/work/garden-planner/.env"],
	],
	[
		"Edit",
		{ file_path: "src/a.ts", old_string: "a", new_string: "b" },
		["change", "--- before\na\n+++ after\nb", "src/a.ts"],
	],
	[
		"Edit",
		{ file_path: `${OUT}/a.ts`, old_string: "GONE", new_string: "GONE" },
		["command", "Edit"],
	],
	["Edit", { file_path: ".env", old_string: "GONE", new_string: "GONE" }, null],
	[
		"MultiEdit",
		{
			file_path: `${OUT}/a.ts`,
			edits: [{ old_string: "GONE", new_string: "GONE" }],
		},
		["command", "MultiEdit"],
	],
	[
		"Write",
		{ file_path: "src/new.ts", content: "KEEP" },
		["change", "KEEP", "src/new.ts"],
	],
	[
		"Write",
		{ file_path: "~/GONE/a.ts", content: "GONE" },
		["command", "Write"],
	],
	["Write", { file_path: "config.local", content: "GONE" }, null],
	[
		"Write",
		{ file_path: "linked/a.ts", content: "GONE" },
		["command", "Write"],
	],
	[
		"NotebookEdit",
		{ notebook_path: `${OUT}/a.ipynb`, new_source: "GONE" },
		["command", "NotebookEdit"],
	],
	[
		"NotebookRead",
		{ notebook_path: `${OUT}/a.ipynb` },
		["command", "NotebookRead"],
	],
	["Grep", { pattern: "login", path: "src" }, ["read", "Grep: login", "src"]],
	["Grep", { pattern: "login" }, ["read", "Grep: login"]],
	["Grep", { pattern: "GONE", path: OUT }, ["command", "Grep"]],
	["Grep", { pattern: "GONE", path: ".env" }, ["read", ".env"]],
	["Glob", { pattern: "src/**/*.ts" }, ["read", "Glob: src/**/*.ts"]],
	["Glob", { pattern: `${OUT}/**/*.ts` }, ["command", "Glob"]],
	["Glob", { pattern: "../*/GONE" }, ["command", "Glob"]],
	["Glob", { pattern: "src/*/../../../GONE" }, ["command", "Glob"]],
	["LS", { path: OUT }, ["command", "LS"]],
	[
		"WebFetch",
		{ url: "https://u:GONE@example.com/p?token=GONE", prompt: "GONE" },
		["read", "WebFetch: https://example.com/p"],
	],
	["WebFetch", { url: `file://${OUT}/a` }, ["read", "WebFetch"]],
	["WebSearch", { query: "vite config" }, ["read", "WebSearch: vite config"]],
	[
		"PowerShell",
		{ command: "npm test" },
		["command", "npm test", "GONE-result"],
	],
	[
		"PowerShell",
		{ command: "Get-ChildItem ..\\GONE" },
		["command", "a command"],
	],
	[
		"PowerShell",
		{ command: '$env:K="a/GONE"; aws s3 ls' },
		["command", "a command"],
	],
	// signs that mean something else there than in a Unix shell
	["PowerShell", { command: "cat ..\\clientx\\a.ts" }, ["command", "cat"]],
	["PowerShell", { command: "npm test @rest" }, ["command", "npm"]],
	["PowerShell", { command: "npm test `\n x" }, ["command", "npm"]],
	["mcp__files__read", { path: "GONE" }, ["read", "mcp__files__read"]],
	[
		"ToolOfTomorrow",
		{ command: "GONE", path: OUT },
		["read", "ToolOfTomorrow"],
	],
	["GONE is no name", { a: 1 }, null],
	...MEMORY_KINDS.tools.nothing.map(
		(name) =>
			[
				name,
				{ prompt: "GONE", bash_id: "GONE", command: "GONE" },
				null,
			] as const,
	),
];

describe("tools", () => {
	it("each has a row in this table", () => {
		const have = new Set([...TOOLS.map(([name]) => name), "Bash"]);
		expect(
			[...MEMORY_KINDS.tools.told, ...MEMORY_KINDS.tools.nothing].filter(
				(name) => !have.has(name),
			),
		).toEqual([]);
	});

	it.each(
		TOOLS.map(
			(t) => [`${t[0]} ${JSON.stringify(t[1]).slice(0, 90)}`, t] as const,
		),
	)("%s", async (_name, [tool, input, told]) => {
		const { neod, got } = await sent(use(tool, input), (pc) => {
			write(pc, `${OUT}/a.ts`, "x");
			pc.links.set(`${ROOT}/config.local`, `${ROOT}/.env`);
			pc.links.set(`${ROOT}/linked`, OUT);
		});
		expect(got).toEqual(told ? [told] : []);
		if (tool !== "PowerShell") expect(neod.bytes()).not.toContain("GONE");
	});
});

it("rows of every other kind give nothing", async () => {
	const attachment = (type: string, extra: object) =>
		row("attachment", { attachment: { type, content: "GONE", ...extra } });
	const { got, neod } = await sent([
		...MEMORY_KINDS.rows.nothing.map((type) =>
			row(type, {
				content: "GONE",
				message: { role: "user", content: "GONE" },
			}),
		),
		row("row-of-tomorrow", { message: { role: "user", content: "GONE" } }),
		...MEMORY_KINDS.attachments.nothing.map((type) =>
			attachment(type, { prompt: "GONE" }),
		),
		attachment("attachment-of-tomorrow", { prompt: "GONE" }),
		attachment("file", { filename: `${ROOT}/.env`, content: { text: "GONE" } }),
		user("summary GONE", { isCompactSummary: true }),
		user("GONE", { isMeta: true }),
		user("GONE", { origin: { kind: "agent" } }),
		user([{ type: "image", source: { data: "GONE" } }]),
		user([{ type: "part-of-tomorrow", text: "GONE" }]),
		user("<task-notification>GONE</task-notification>"),
		user("<local-command-stdout>GONE</local-command-stdout>"),
		user("<user-prompt-submit-hook>GONE</user-prompt-submit-hook>"),
		row("assistant", {
			message: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "GONE" }],
			},
		}),
		user("KEEP"),
	]);
	expect(got).toEqual([["message", "KEEP"]]);
	expect(neod.bytes()).not.toContain("GONE");
});

it("a helper's rows go through the same gate", async () => {
	const pc = computer();
	write(pc, `${ROOT}/src/a.ts`, "x");
	write(pc, `${OUT}/a.ts`, "x");
	write(pc, `${ROOT}/.env`, "K=VALUEq7-lantern-9");
	write(pc, `${DIR}/${SESSION}.jsonl`, "");
	write(
		pc,
		`${DIR}/${SESSION}/subagents/agent-a1.jsonl`,
		[
			...use("Bash", { command: `cat ${OUT}/a.ts | sort` }),
			...use("Read", { file_path: `${OUT}/a.ts` }),
			user("KEEP VALUEq7-lantern-9"),
		]
			.map(
				(r) =>
					`${JSON.stringify({ ...r, isSidechain: true, agentId: "a1" })}\n`,
			)
			.join(""),
		START + 60_000,
	);
	pc.replies = ["Yes"];
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	expect(neod.all().map((r) => [r.text, r.lane])).toEqual([
		["cat", "a1"],
		["Read", "a1"],
		["KEEP [secret removed: secret file]", "a1"],
	]);
	expect(neod.bytes()).not.toMatch(/GONE|VALUE/);
});
