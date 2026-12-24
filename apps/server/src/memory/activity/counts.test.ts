import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MEMORY_TIMELINE_DEFAULTS,
	type MemorySpend,
	type MemoryTimeline,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AT,
	type MemoryApp,
	startMemoryApp,
} from "../../../test/memory-app.js";

// Token sums of folders answered No: taken per computer, hour and model, and only while the owner's switch is on.
const HOUR = 3_600_000;

let dir: string;
let app: MemoryApp;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-counts-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const hour = AT - (AT % HOUR) - HOUR;
const row = (input: number, extra: object = {}) => ({
	hour,
	model: "claude-opus-5-6",
	input,
	output: 2,
	cacheRead: 3,
	cacheWrite: 4,
	...extra,
});
const delivery = (batch: string, ...hours: object[]) => ({
	v: 1,
	batch,
	hours,
});
const kept = () =>
	app.h.db.$client
		.prepare("select device_id, hour, model, input from memory_count")
		.all();
const heard = async (token: string) =>
	(await app.post("hello", { v: 1, folders: [] }, token)).json() as {
		countNo?: boolean;
	};

describe("counting folders answered No", () => {
	test("hello says whether neod counts", async () => {
		const laptop = await app.computer("laptop");
		expect(await app.get("memory.usage.countNo")).toEqual({ on: true });
		expect((await heard(laptop.token)).countNo).toBe(true);
		await app.run("memory.usage.setCountNo", { on: false });
		expect(await app.get("memory.usage.countNo")).toEqual({ on: false });
		expect(await heard(laptop.token)).toEqual({ projects: [] });
	});

	test("sums are added per computer, hour and model, once a batch", async () => {
		const laptop = await app.computer("laptop");
		const first = delivery(randomUUID(), row(10));
		for (const body of [first, first, delivery(randomUUID(), row(5))]) {
			const res = await app.post("counts", body, laptop.token);
			expect(res.json()).toEqual({ stored: true });
		}
		expect(kept()).toEqual([
			{
				device_id: laptop.device,
				hour,
				model: "claude-opus-5-6",
				input: 15,
			},
		]);
		const spend = await app.get<MemorySpend>("memory.usage.spend", {
			period: "30d",
			by: "project",
		});
		expect(spend.rows).toMatchObject([{ key: null }]);
		// never on the timeline
		const timeline = await app.get<MemoryTimeline>("memory.timeline.range", {
			from: hour - HOUR,
			to: AT + HOUR,
		});
		expect(timeline.entries).toEqual([]);
	});

	test("anything that could say which folder is refused", async () => {
		const laptop = await app.computer("laptop");
		const batch = randomUUID();
		for (const body of [
			{ ...delivery(batch, row(1)), localId: randomUUID() },
			{ ...delivery(batch, row(1)), session: "claude-1" },
			delivery(batch, row(1, { folder: "~/garden" })),
			delivery(batch, row(1, { model: "~/garden" })),
			delivery(batch, row(1, { hour: hour + 1 })),
		]) {
			const res = await app.post("counts", body, laptop.token);
			expect(res.statusCode).toBe(400);
		}
		expect(kept()).toEqual([]);
	});

	test("off, or usage not collected from that computer: refused", async () => {
		const laptop = await app.computer("laptop");
		const send = () =>
			app.post("counts", delivery(randomUUID(), row(1)), laptop.token);
		await app.run("memory.timeline.setSettings", {
			...MEMORY_TIMELINE_DEFAULTS,
			collect: {
				...MEMORY_TIMELINE_DEFAULTS.collect,
				usageOff: [laptop.device],
			},
		});
		expect((await heard(laptop.token)).countNo).toBeUndefined();
		expect((await send()).json()).toEqual({ stop: true });
		await app.run("memory.timeline.setSettings", MEMORY_TIMELINE_DEFAULTS);
		await app.run("memory.usage.setCountNo", { on: false });
		expect((await send()).json()).toEqual({ stop: true });
		expect(kept()).toEqual([]);
	});

	test("what was counted is deleted, and the decision is written down", async () => {
		const laptop = await app.computer("laptop");
		await app.post("counts", delivery(randomUUID(), row(1)), laptop.token);
		await app.run("memory.usage.deleteCounts");
		expect(kept()).toEqual([]);
		expect(
			readFileSync(join(dir, "memory-deletions", "decisions.jsonl"), "utf8"),
		).toContain('"kind":"counts"');
	});
});
