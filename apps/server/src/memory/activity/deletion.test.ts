import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MemoryActivityEvent, MemoryProjectSummary } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";
import { SecretStore } from "../../secrets/store.js";
import { applyDecisions, createDecisionLog } from "../decisions.js";
import { createExport } from "../export.js";
import { createActivityKeys } from "../keys.js";
import { memoryDirs } from "../location.js";
import { createActivity } from "./store.js";

// What computers reported goes when the owner deletes it, stays gone after a restore, and is in the export. Made-up values only.
const KEY = randomBytes(32);
const SUBJECT = "MARKERsubject7qzheron";
const NOTE = "MARKERnote7qzplover";

let dir: string;
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-activity-deletion-"));
	app = await startMemoryApp(join(dir, "memory"), {
		appDeps: { dataKey: KEY, memory: { dir: join(dir, "memory") } },
	});
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const store = () => {
	const keys = createActivityKeys(new SecretStore(app.h.db, KEY, () => AT));
	return {
		keys,
		activity: createActivity({ db: app.h.db, keys, clock: () => AT }),
	};
};
const events = (subject = SUBJECT): MemoryActivityEvent[] => [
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
		author: "0123456789abcdef",
		nth: 0,
		added: 1,
		removed: 1,
		files: 1,
		subject,
		byClaude: false,
	},
];
const count = (table: string) =>
	app.h.db.$client
		.prepare(`select count(*) from ${table}`)
		.pluck()
		.get() as number;

/** A computer with one project that has a conversation, activity and a note. */
async function filled() {
	const laptop = await app.computer("laptop");
	const folder = laptop.folder("garden-planner");
	await folder.answer("yes");
	await folder.send("ext-1", [message("u1", "a row")], "Beds");
	const [project] = await app.get<MemoryProjectSummary[]>(
		"memory.projects.list",
	);
	const id = project?.id as string;
	const { activity, keys } = store();
	activity.add(
		{ device: laptop.device, project: id, session: "ext-1", full: true },
		events(),
	);
	activity.notes.add(id, AT - 1000, NOTE);
	return { project: id, device: laptop.device, activity, keys };
}

describe("deleting what computers reported", () => {
	test("a project's data takes its activity and notes, and is written down", async () => {
		const { project } = await filled();
		await app.confirm();
		await app.run("memory.storage.delete", { by: "project", project });
		for (const table of ["memory_usage", "memory_commit", "memory_note"])
			expect(count(table)).toBe(0);
		const log = createDecisionLog(memoryDirs(join(dir, "memory")).deletions);
		expect(log.read().decisions).toContainEqual({
			kind: "activity",
			what: { by: "project", project },
			at: AT,
		});
	});

	test("forgetting a project removes its activity key too", async () => {
		const { project, keys } = await filled();
		expect(keys.get(project)).not.toBeNull();
		await app.confirm();
		await app.run("memory.projects.forget", { project });
		expect(count("memory_usage")).toBe(0);
		expect(store().keys.get(project)).toBeNull();
	});

	test("by computer takes what it sent", async () => {
		const { device } = await filled();
		await app.confirm();
		await app.run("memory.storage.delete", { by: "device", device });
		expect(count("memory_usage")).toBe(0);
		expect(count("memory_note")).toBe(1);
	});

	test("a restore does not bring removed activity back", async () => {
		const { project, activity, device } = await filled();
		const gone = () =>
			applyDecisions({
				db: app.h.db,
				raw: { purge: async () => {} },
				decisions: [
					{ kind: "activity", what: { by: "project", project }, at: AT },
					{ kind: "counts", at: AT },
				],
				projects: { enforce() {} },
				devices: { enforce() {} },
				activity,
			});
		app.h.db.$client
			.prepare(
				"insert into memory_count (device_id, hour, model, input, output, cache_read, cache_write) values (?, ?, 'other', 1, 1, 1, 1)",
			)
			.run(device, AT - 3_600_000);
		await gone();
		for (const table of [
			"memory_usage",
			"memory_commit",
			"memory_note",
			"memory_count",
		])
			expect(count(table)).toBe(0);
	});

	test("the export holds the activity, the subjects and notes readable", async () => {
		const { activity } = await filled();
		const exporter = createExport({
			db: app.h.db,
			raw: { read: async () => [] },
			places: {
				state: () => ({ at: { location: "system" as const }, moving: null }),
				root: async () => dir,
			} as never,
			clock: () => AT,
			keepMonths: () => 12,
			activity,
		});
		const { body } = await exporter.open();
		const chunks: Buffer[] = [];
		for await (const chunk of body) chunks.push(chunk);
		const zip = join(dir, "export.zip");
		await writeFile(zip, Buffer.concat(chunks));
		await promisify(execFile)("/usr/bin/unzip", [
			"-q",
			zip,
			"-d",
			join(dir, "out"),
		]);
		const text = await readFile(
			join(dir, "out", "memory", "activity.jsonl"),
			"utf8",
		);
		const lines = text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string });
		expect(lines.map((line) => line.type).sort()).toEqual([
			"commit",
			"note",
			"usage",
		]);
		expect(text).toContain(SUBJECT);
		expect(text).toContain(NOTE);
	});
});
