import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryDays,
	type MemoryLimits,
	type MemoryRow,
	type MemorySpend,
	type MemoryTimeline,
	type MemoryTimelineSettings,
	type MemoryWeek,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	startMemoryApp,
} from "../../../test/memory-app.js";

// The timeline and usage calls of the running app: a computer delivers, the owner looks. Made-up data only.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let dir: string;
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-activity-app-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const row = (uuid: string, at: number): MemoryRow => ({
	uuid,
	at,
	kind: "message",
	text: `text of ${uuid}`,
});

/** A computer with a Yes folder, two rows of a conversation and what it reported about them. */
async function delivered() {
	const laptop = await app.computer("laptop");
	const folder = laptop.folder("garden");
	await folder.hello();
	await folder.answer("yes", { older: false, folder: "~/garden" });
	await folder.send(
		"claude-1",
		[row("u1", AT - 3 * HOUR), row("u2", AT - HOUR)],
		"Raise the beds",
	);
	const heard = (await folder.hello()).json() as {
		projects: { yesAt: number }[];
	};
	const res = await app.post(
		"activity",
		{
			v: 1,
			localId: folder.localId,
			session: "claude-1",
			yesAt: heard.projects[0]?.yesAt,
			events: [
				{
					type: "usage",
					key: "t:main:0",
					at: AT - 2 * HOUR,
					model: "claude-opus-5-6",
					agent: false,
					input: 100,
					output: 10,
					cacheRead: 5,
					cacheWrite: 0,
					costTotal: 2,
				},
				{
					type: "limit",
					at: AT - 2 * HOUR,
					window: "five_hour",
					percent: 50,
					resetsAt: AT + 2 * HOUR,
					account: "0123456789abcdef",
				},
			],
		},
		laptop.token,
	);
	expect(res.statusCode).toBe(200);
	return laptop;
}

const range = { from: AT - 7 * DAY, to: AT + DAY };

describe("memory.timeline and memory.usage", () => {
	test("the week's answer is asked for with a call of its own; without a model it is the list", async () => {
		await delivered();
		const found = await app.run<MemoryWeek>("memory.timeline.answer", {
			from: AT - 6 * DAY,
			to: AT + DAY,
		});
		expect(found).toMatchObject({ why: "off", written: null });
		expect(found.sources.map((s) => s.title)).toContain("Raise the beds");
		expect(found.counts[0]).toMatchObject({ sessions: 1 });
	});

	test("what was delivered is answered, and a place opens at its message", async () => {
		const laptop = await delivered();
		const found = await app.get<MemoryTimeline>("memory.timeline.range", range);
		const session = found.entries.find((e) => e.kind === "session");
		expect(session).toMatchObject({
			title: "Raise the beds",
			tokens: 110,
			device: laptop.device,
		});
		const id = (session as { session: string }).session;
		const place = (at: number) =>
			app.get<{ number: number | null }>("memory.timeline.place", {
				session: id,
				at,
			});
		expect(await place(AT - 4 * HOUR)).toEqual({ number: 1 });
		expect(await place(AT - 2 * HOUR)).toEqual({ number: 2 });
		expect(await place(AT)).toEqual({ number: 2 });

		const limits = await app.get<MemoryLimits>("memory.usage.limits", {});
		expect(limits.accounts[0]?.limits[0]).toMatchObject({
			window: "five_hour",
			percent: 50,
		});
		const spend = await app.get<MemorySpend>("memory.usage.spend", {
			period: "five_hour",
			by: "model",
		});
		expect(spend.rows).toEqual([
			expect.objectContaining({ key: "claude-opus-5-6", limitPart: 50 }),
		]);
		const days = await app.get<MemoryDays>("memory.usage.days", {
			...range,
			by: "computer",
		});
		expect(days.rows).toEqual([
			{ at: expect.any(Number), key: laptop.device, tokens: 110 },
		]);
	});

	test("notes are added and deleted; no audit line holds a word of one", async () => {
		const { id } = await app.run<{ id: string }>("memory.timeline.noteAdd", {
			project: null,
			at: AT,
			text: "MARKERnote order the soil",
		});
		const notes = async () =>
			(
				await app.get<MemoryTimeline>("memory.timeline.range", range)
			).entries.filter((e) => e.kind === "note");
		expect(await notes()).toEqual([
			expect.objectContaining({ id, text: "MARKERnote order the soil" }),
		]);
		await app.run("memory.timeline.noteDelete", { id });
		expect(await notes()).toEqual([]);
		const audit = JSON.stringify(
			app.h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("memory.timeline.noteAdd");
		expect(audit).not.toContain("MARKERnote");
	});

	test("the settings are read and set", async () => {
		expect(
			await app.get<MemoryTimelineSettings>("memory.timeline.settings"),
		).toEqual(MEMORY_TIMELINE_DEFAULTS);
		await app.run("memory.timeline.setSettings", {
			...MEMORY_TIMELINE_DEFAULTS,
			weekStarts: 0,
		});
		expect(
			await app.get<MemoryTimelineSettings>("memory.timeline.settings"),
		).toMatchObject({ weekStarts: 0 });
	});

	test("asking GitHub is off; a key is taken and never given back", async () => {
		const key = "github_pat_MARKERkey0000000000000000";
		expect(await app.get("memory.github.status")).toEqual({
			on: false,
			keys: [],
			repos: [],
		});
		await app.run("memory.github.setOn", { on: true });
		await app.run("memory.github.setKey", { owner: "Example-User", key });
		const status = await app.get("memory.github.status");
		expect(status).toMatchObject({
			on: true,
			keys: [{ owner: "example-user", endsIn: "0000" }],
		});
		// the mock host has no fetch: nothing is asked, and "Check now" says nothing
		await app.run("memory.github.checkNow");
		await expect(
			app.run("memory.github.setKey", {
				owner: "example-user",
				key: "MARKERpassword",
			}),
		).rejects.toThrow(/does not look like a GitHub token/);
		const audit = JSON.stringify(
			app.h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("memory.github.setKey");
		expect(audit).not.toContain("MARKER");
		await app.run("memory.github.removeKey", { owner: "example-user" });
		expect(await app.get("memory.github.status")).toMatchObject({ keys: [] });
	});

	test("a range longer than two months is refused", async () => {
		await expect(
			app.get("memory.timeline.range", { from: AT - 90 * DAY, to: AT }),
		).rejects.toThrow(/BAD_REQUEST/);
	});

	test("a signed-out call is refused", async () => {
		for (const path of [
			`memory.timeline.range?input=${encodeURIComponent(JSON.stringify(range))}`,
			"memory.timeline.settings",
			"memory.usage.limits?input=%7B%7D",
		]) {
			const res = await app.h.app.inject({
				method: "GET",
				url: `/trpc/${path}`,
				remoteAddress: "127.0.0.1",
				headers: { "x-neo-listener": "internal" },
			});
			expect(res.statusCode).toBe(401);
		}
	});
});
