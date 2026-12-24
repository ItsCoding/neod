import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryActivityEvent,
	type MemoryProjectSummary,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	startMemoryApp,
} from "../../../test/memory-app.js";

// The device route for what computers report about their work, through the running app. Made-up values only.
const SUBJECT = "MARKERsubject7qzheron";

let dir: string;
let logs: string[];
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-activity-route-"));
	logs = [];
	app = await startMemoryApp(join(dir, "memory"), { logs });
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const events: MemoryActivityEvent[] = [
	{
		type: "usage",
		key: "t1:main:0",
		at: AT - 1000,
		model: "claude-opus-5-6",
		agent: false,
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
	},
	{
		type: "commit",
		at: AT - 1000,
		sha: "c".repeat(40),
		branch: "feat/beds",
		added: 5,
		removed: 1,
		files: 1,
		subject: SUBJECT,
		byClaude: true,
	},
	{
		type: "limit",
		at: AT - 1000,
		window: "five_hour",
		percent: 40,
		account: "",
	},
];
const rows = <T>(sql: string) => app.h.db.$client.prepare(sql).all() as T[];
const count = (table: string) =>
	(
		rows<{ n: number }>(`select count(*) as n from ${table}`)[0] as {
			n: number;
		}
	).n;

/** A computer with a folder that was answered. */
async function answered(answer: string) {
	const computer = await app.computer("laptop");
	const folder = computer.folder("garden-planner");
	if (answer === "waiting") await folder.hello();
	else await folder.answer(answer);
	const send = (body: object = {}) =>
		app.post(
			"activity",
			{ v: 1, localId: folder.localId, session: "ext-1", events, ...body },
			computer.token,
		);
	return { computer, folder, send };
}

describe("POST /api/memory/device/activity", () => {
	test("a Yes stores what was reported, once", async () => {
		const { send } = await answered("yes");
		const first = await send();
		expect(first.statusCode).toBe(200);
		expect(first.json()).toEqual({ stored: 3, known: 0 });
		expect((await send()).json()).toEqual({ stored: 0, known: 3 });
		expect(count("memory_usage")).toBe(1);
		expect(count("memory_commit")).toBe(1);
		expect(count("memory_limit")).toBe(1);
	});

	test.each([
		["no", "no"],
		["later", "later"],
		["waiting", null],
	])(
		"a folder answered %s gets stop and nothing is stored",
		async (given, answer) => {
			const { send } = await answered(given);
			expect((await send()).json()).toEqual({ stop: true, answer });
			for (const table of ["memory_usage", "memory_commit", "memory_limit"])
				expect(count(table)).toBe(0);
		},
	);

	test("Only facts stores numbers only", async () => {
		const { send } = await answered("facts");
		expect((await send()).json()).toEqual({ stored: 3, known: 0 });
		expect(rows("select sealed from memory_commit")).toEqual([
			{ sealed: null },
		]);
	});

	test("a blocked project gets stop", async () => {
		const { send } = await answered("yes");
		const [project] = await app.get<MemoryProjectSummary[]>(
			"memory.projects.list",
		);
		await app.run("memory.projects.block", {
			project: project?.id,
			blocked: true,
		});
		expect((await send()).json()).toEqual({ stop: true, answer: "no" });
		expect(count("memory_usage")).toBe(0);
	});

	test("another computer's folder is not taken", async () => {
		const { folder } = await answered("yes");
		const other = await app.computer("tower");
		const res = await app.post(
			"activity",
			{ v: 1, localId: folder.localId, session: "ext-1", events },
			other.token,
		);
		expect(res.json()).toEqual({ stop: true, answer: null });
		expect(count("memory_usage")).toBe(0);
	});

	test("a removed computer and a call without a token are refused", async () => {
		const { computer, send } = await answered("yes");
		expect((await app.post("activity", {})).statusCode).toBe(401);
		await app.run("memory.computers.remove", { device: computer.device });
		expect((await send()).statusCode).toBeGreaterThanOrEqual(401);
		expect(count("memory_usage")).toBe(0);
	});

	test("an unknown field and too large a body are refused", async () => {
		const { send } = await answered("yes");
		expect((await send({ cwd: "/srv" })).statusCode).toBe(400);
		expect(
			(await send({ padding: "x".repeat(2 * 1024 * 1024) })).statusCode,
		).toBe(413);
		expect(count("memory_usage")).toBe(0);
	});

	test("a source the owner switched off is taken and not kept", async () => {
		const { send, computer } = await answered("yes");
		await app.run("memory.timeline.setSettings", {
			...MEMORY_TIMELINE_DEFAULTS,
			collect: {
				usage: true,
				git: false,
				prs: true,
				usageOff: [computer.device],
			},
		});
		// the computer drops them from what still waits
		expect((await send()).json()).toEqual({ stored: 0, known: 3 });
		for (const table of ["memory_usage", "memory_commit", "memory_limit"])
			expect(count(table)).toBe(0);
	});

	test("no log line and no audit line holds a subject", async () => {
		const { send } = await answered("yes");
		await send();
		await send({ cwd: SUBJECT });
		expect(logs.join("\n")).not.toContain(SUBJECT);
		expect(JSON.stringify(rows("select * from audit"))).not.toContain(SUBJECT);
	});
});
