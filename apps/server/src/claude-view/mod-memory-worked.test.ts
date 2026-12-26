// What a session learns belongs to the project it works in, not the one it was opened in: what is remembered, the Agent
// files and the tokens follow the folder of the moment, and only that folder's answer counts. Made-up folders and words.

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
	write,
} from "./mod-memory-harness.js";

const BILLING = `${HOME}/work/billing`;
const BILLING_DIR = `${HOME}/.claude/projects/-home-user-work-billing`;
const STRANGER = `${HOME}/work/customer`;
const refused = (folder: string) =>
	`neod does not remember ${folder}, the folder you work in now, so nothing was sent.`;

const usage = {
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
};

/** A session of `root`, answered; the folder's random id. */
async function open(
	pc: Computer,
	neod: Neod,
	root: string,
	dir: string,
	answer: string,
) {
	pc.root = root;
	pc.dir = dir;
	pc.repo = null;
	pc.replies = [answer];
	const file = `${dir}/${SESSION}.jsonl`;
	if (!pc.files.has(file)) write(pc, file, "");
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	pc.now += 60_000;
	const projects = JSON.parse(
		pc.store.get("projects")?.value ?? "{}",
	) as Record<string, { localId: string; roots: string[] }>;
	const project = Object.values(projects).find((p) => p.roots.includes(root));
	return { claude, localId: project?.localId ?? "" };
}

/** Billing answered as said, then a session opened in the garden planner, answered Yes. */
async function two(billing: "Yes" | "No" = "Yes") {
	const pc = computer();
	const neod = new Neod();
	neod.countNo = true;
	write(pc, `${ROOT}/src/a.ts`, "x");
	write(pc, `${ROOT}/vendor/inner/.git/HEAD`, "ref: x");
	write(pc, `${BILLING}/src/b.ts`, "x");
	write(pc, `${STRANGER}/notes.txt`, "x");
	const other = await open(pc, neod, BILLING, BILLING_DIR, billing);
	neod.ids.set(other.localId, "p-billing");
	const own = await open(pc, neod, ROOT, DIR, "Yes");
	const from = neod.sent.length;
	/** What left the computer since the second session began, by its route. */
	const after = (path: string) =>
		neod.sent
			.slice(from)
			.filter((s) => s.url.endsWith(`/${path}`))
			.map((s) => JSON.parse(s.body));
	const called = () => after("mcp").map((c) => c.params.arguments);
	return {
		pc,
		neod,
		claude: own.claude,
		garden: own.localId,
		billing: other.localId,
		after,
		called,
	};
}

describe("a session that works in another project", () => {
	it("remembers into that project, typed or called, and says which", async () => {
		const s = await two();
		s.pc.cwd = `${BILLING}/src`;
		expect(await s.claude.remember("the ledger is monthly")).toBe(
			"✓ neod remembers for “billing”: the ledger is monthly",
		);
		await s.claude.prompt("The ledger closes on Friday.");
		expect(
			await s.claude.tool("memory_remember", {
				text: "The ledger closes on Friday",
				quote: "The ledger closes on Friday",
			}),
		).toContain("neod remembers your words for “billing”:");
		expect(s.after("remember").map((r) => [r.localId, r.by])).toEqual([
			[s.billing, "command"],
			[s.billing, "claude"],
		]);
		await s.claude.tool("memory_remember", { text: "the totals are rounded" });
		expect(s.called().at(-1)).toMatchObject({ project: "p-billing" });
		// back in its own folder
		s.pc.cwd = undefined;
		expect(await s.claude.remember("the hose is green")).toBe(
			"✓ neod remembers: the hose is green",
		);
		expect(s.after("remember").at(-1)?.localId).toBe(s.garden);
		expect(s.neod.refused).toEqual([]);
	});

	it("keeps no fact for another project than the one worked in", async () => {
		const s = await two();
		s.pc.cwd = BILLING;
		expect(
			await s.claude.tool("memory_remember", {
				text: "the totals are rounded",
				project: "p-garden",
			}),
		).toBe(
			"neod keeps what is learned in a folder with that folder's project (“billing”). Nothing was stored: leave `project` out.",
		);
		expect(s.after("mcp")).toEqual([]);
		expect(s.after("remember")).toEqual([]);
	});

	it.each([
		["nobody was asked about", "Yes", STRANGER, "~/work/customer"],
		["answered No", "No", BILLING, "~/work/billing"],
		[
			"that is a repository of its own inside the project",
			"Yes",
			`${ROOT}/vendor/inner`,
			"~/work/garden-planner/vendor/inner",
		],
	] as const)(
		"in a folder %s sends nothing, and names it",
		async (_, billing, folder, shown) => {
			const s = await two(billing);
			s.pc.cwd = folder;
			expect(await s.claude.remember("kept to myself")).toBe(refused(shown));
			for (const [tool, args] of [
				["memory_remember", { text: "kept to myself" }],
				["memory_search", { query: "kept to myself" }],
				["agent_files_write", { name: "plan.md", text: "kept to myself" }],
				["agent_files_read", { name: "plan.md" }],
			] as const)
				expect(await s.claude.tool(tool, args), tool).toBe(refused(shown));
			expect([...s.after("remember"), ...s.after("mcp")]).toEqual([]);
			expect(s.neod.bytes()).not.toContain("kept to myself");
			expect(s.pc.asked.map((a) => a.question).join()).not.toContain(
				"Agent files",
			);
		},
	);

	it("says that neod is away, not that the folder is unknown, where it cannot ask", async () => {
		const s = await two();
		s.neod.away = true;
		s.pc.cwd = BILLING;
		expect(await s.claude.tool("memory_search", { query: "ledger" })).toBe(
			"neod cannot be reached right now, so memory is not available.",
		);
	});

	it("takes a temporary folder for the session's own", async () => {
		const s = await two();
		s.pc.env.TMPDIR = "/tmp/claude-1";
		s.pc.cwd = "/tmp/claude-1/build";
		expect(await s.claude.remember("the hose is green")).toBe(
			"✓ neod remembers: the hose is green",
		);
		expect(s.after("remember").at(-1)?.localId).toBe(s.garden);
	});

	it("names the project a file of Agent files is kept with", async () => {
		const s = await two();
		s.pc.cwd = BILLING;
		s.pc.replies.push("Yes, write it");
		expect(
			await s.claude.tool("agent_files_write", {
				name: "plan.md",
				text: "one\n",
			}),
		).toBe("RESULT of agent_files_write");
		expect(s.pc.asked.at(-1)?.question).toContain(
			"into neod's Agent files, kept with the project “billing”",
		);
		expect(s.called().at(-1)).toMatchObject({ project: "p-billing" });
		s.pc.cwd = undefined;
		s.pc.replies.push("Yes, write it");
		await s.claude.tool("agent_files_write", {
			name: "plan.md",
			text: "two\n",
		});
		expect(s.pc.asked.at(-1)?.question).toContain(
			"kept with the project “garden-planner”",
		);
		expect(s.called().at(-1)).toMatchObject({ project: "p-garden" });
	});

	it("reads from there under that folder's answer", async () => {
		const s = await two();
		s.pc.cwd = BILLING;
		expect(await s.claude.tool("memory_search", { query: "ledger" })).toBe(
			"RESULT of memory_search",
		);
	});

	it("counts the tokens to the project worked in", async () => {
		const s = await two();
		const counted = () =>
			s
				.after("activity")
				.flatMap((r) =>
					r.events
						.filter((e: { type: string }) => e.type === "usage")
						.map(() => r.localId as string),
				);
		const step = async (index: number) => {
			await s.claude.step({ turnId: "turn-1", index }, { ...usage, index });
			await s.claude.turn();
			await pass(s.pc, 120_000);
		};
		s.pc.cwd = `${BILLING}/src`;
		await step(1);
		expect(counted()).toEqual([s.billing]);
		// nobody was asked about this one: its numbers go to no project
		s.pc.cwd = STRANGER;
		await step(2);
		expect(counted()).toEqual([s.billing]);
		s.pc.cwd = undefined;
		await step(3);
		expect(counted()).toEqual([s.billing, s.garden]);
		expect(s.neod.refused).toEqual([]);
	});
});
