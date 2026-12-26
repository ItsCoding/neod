import type { MemoryDeleteSize } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { setting } from "../db/schema.js";
import { createKeep, monthsBefore } from "./keep.js";
import { makeStorage, NOW, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
/** What the job asked the removal for, in order. */
let asked: (string | number)[];

beforeEach(async () => {
	h = await makeStorage();
	asked = [];
});
afterEach(async () => {
	await h.cleanup();
});

const none: MemoryDeleteSize = {
	sessions: 0,
	bytes: 0,
	facts: 0,
	notes: 0,
	summaries: 0,
};
const removal = {
	async finish() {
		asked.push("finish");
	},
	async deleteBefore(before: number) {
		asked.push(before);
		return none;
	},
};
const keep = (everyMs?: number) =>
	createKeep({ db: h.db, clock: h.clock, removal, everyMs });
const at = (iso: string) => Date.parse(iso);

describe("how long conversations are kept", () => {
	test("months are calendar months, and a short month ends where it ends", () => {
		expect(monthsBefore(at("2026-12-23T10:00:00Z"), 12)).toBe(
			at("2025-12-23T10:00:00Z"),
		);
		expect(monthsBefore(at("2026-03-31T10:00:00Z"), 1)).toBe(
			at("2026-02-28T10:00:00Z"),
		);
		expect(monthsBefore(at("2026-01-15T10:00:00Z"), 3)).toBe(
			at("2025-10-15T10:00:00Z"),
		);
	});

	test("12 months unless the owner chose otherwise; the job finishes old deletions, then deletes", async () => {
		const job = keep();
		expect(job.months()).toBe(12);
		await job.run();
		expect(asked).toEqual(["finish", monthsBefore(NOW, 12)]);
		job.setMonths(3);
		expect(job.months()).toBe(3);
		asked = [];
		await job.run();
		expect(asked).toEqual(["finish", monthsBefore(NOW, 3)]);
	});

	test("no limit deletes nothing", async () => {
		const job = keep();
		job.setMonths(null);
		expect(job.months()).toBeNull();
		await job.run();
		expect(asked).toEqual(["finish"]);
	});

	test("a setting that cannot be read deletes nothing", async () => {
		h.db
			.insert(setting)
			.values({ key: "memory.keep", value: { keepMonths: 1 }, updatedAt: 1 })
			.run();
		const job = keep();
		expect(job.months()).toBeNull();
		await job.run();
		expect(asked).toEqual(["finish"]);
	});

	test("runs at the start and then again and again, until it is stopped", async () => {
		const job = keep(20);
		job.start();
		await new Promise((resolve) => setTimeout(resolve, 110));
		job.stop();
		const rounds = asked.filter((a) => a === "finish").length;
		expect(rounds).toBeGreaterThan(1);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(asked.filter((a) => a === "finish")).toHaveLength(rounds);
	});

	test("a round that fails is tried again at the next one", async () => {
		let rounds = 0;
		const logged: string[] = [];
		const job = createKeep({
			db: h.db,
			clock: h.clock,
			everyMs: 20,
			log: (message) => void logged.push(message),
			removal: {
				async finish() {
					rounds++;
					throw new Error("the disk is full near /var/lib/neo");
				},
				deleteBefore: removal.deleteBefore,
			},
		});
		job.start();
		await new Promise((resolve) => setTimeout(resolve, 110));
		job.stop();
		expect(rounds).toBeGreaterThan(1);
		expect(logged[0]).toBe("memory: old conversations could not be deleted");
	});
});
