import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createUsage } from "../../assistant/usage.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { memoryProject, memoryRun, memoryRunRequest } from "../../db/schema.js";
import { fit, pagesBudget, worstCaseMicros } from "./cost.js";
import type { PageRequest } from "./prompt.js";

const NOW = Date.UTC(2026, 11, 25, 2);
const LAST_MONTH = Date.UTC(2026, 10, 30);

const open = () => {
	const db = openDb(":memory:");
	runMigrations(db);
	db.insert(memoryProject)
		.values({ id: "p1", name: "garden-planner", createdAt: 1 })
		.run();
	return db;
};
let db: ReturnType<typeof open>;
let n: number;
beforeEach(() => {
	db = open();
	n = 0;
});
afterEach(() => db.$client.close());

/** A request of a run, as the curator leaves it. */
function out(
	worstMicros: number,
	run: { startedAt?: number; endedAt?: number | null } = {},
	appliedAt: number | null = null,
) {
	const id = `r${++n}`;
	db.insert(memoryRun)
		.values({
			id,
			state: run.endedAt ? "failed" : "waiting",
			startedAt: run.startedAt ?? NOW,
			endedAt: run.endedAt ?? null,
		})
		.run();
	db.insert(memoryRunRequest)
		.values({
			customId: `c${n}`,
			runId: id,
			kind: "write",
			projectId: "p1",
			model: "claude-sonnet-5-5",
			worstMicros,
			appliedAt,
		})
		.run();
}

const budget = (limitUsd: number) =>
	pagesBudget({
		db,
		usage: createUsage(db, () => NOW),
		limitUsd,
		now: NOW,
	});

const request = (chars: number): PageRequest => ({
	model: "claude-sonnet-5-5",
	max_tokens: 8000,
	system: "s".repeat(chars),
	messages: [{ role: "user", content: "" }],
	output_config: { effort: "low", format: { type: "json_schema", schema: {} } },
});

describe("the worst a request can cost", () => {
	test("a token for every byte in, a full answer out, at half price", () => {
		const params = request(30_000);
		const chars = JSON.stringify(params).length;
		// $1 and $5 a million tokens in a batch
		expect(worstCaseMicros("claude-sonnet-5-5", params)).toBe(
			chars + 8000 * 5,
		);
	});

	test("text outside Latin counts by its bytes of UTF-8, not by its characters", () => {
		const params = request(0);
		const [message] = params.messages;
		if (!message) throw new Error("no message");
		const ascii = worstCaseMicros("claude-sonnet-5-5", params);
		message.content = "水".repeat(1000);
		expect(worstCaseMicros("claude-sonnet-5-5", params)).toBe(ascii + 3000);
	});

	test("an unknown model is refused", () => {
		expect(() => worstCaseMicros("another", request(1))).toThrow("no price");
	});
});

describe("the month's limit for pages", () => {
	test("is what was spent on pages and what may still be", () => {
		const usage = createUsage(db, () => NOW);
		usage.recordPages(
			"claude-sonnet-5-5",
			{
				inputTokens: 1_000_000,
				outputTokens: 0,
				cacheWriteTokens: 0,
				cacheReadTokens: 0,
			},
			"run",
		);
		// other sources have their own limits
		usage.recordMemory("claude-sonnet-5-5", {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cacheWriteTokens: 0,
			cacheReadTokens: 0,
		});
		out(500_000);
		expect(budget(5)).toBe(5_000_000 - 1_000_000 - 500_000);
		expect(budget(1)).toBe(-500_000);
	});

	test("counts requests still out, and those of a run of this month that ended without an answer", () => {
		out(1);
		out(2, { startedAt: LAST_MONTH });
		out(4, { startedAt: NOW - 1000, endedAt: NOW });
		out(8, { startedAt: LAST_MONTH, endedAt: LAST_MONTH + 1 });
		out(16, {}, NOW);
		expect(5_000_000 - budget(5)).toBe(1 + 2 + 4);
	});
});

describe("what fits", () => {
	const items = [6, 5, 4, 1].map((worstMicros) => ({ worstMicros }));
	const costs = (list: { worstMicros: number }[]) =>
		list.map((i) => i.worstMicros);

	test("is taken in order; what does not fit waits", () => {
		const { send, wait } = fit(11, items);
		expect(costs(send)).toEqual([6, 5]);
		expect(costs(wait)).toEqual([4, 1]);
		expect(costs(fit(10, items).send)).toEqual([6, 4]);
	});

	test("$0 sends nothing", () => {
		expect(budget(0)).toBe(0);
		expect(fit(budget(0), items).send).toEqual([]);
		expect(fit(-5, items).send).toEqual([]);
	});
});
