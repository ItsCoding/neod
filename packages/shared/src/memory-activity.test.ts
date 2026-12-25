import { describe, expect, test } from "vitest";
import {
	MEMORY_ACTIVITY_MAX,
	MemoryActivityEvent,
	MemoryActivityReply,
	MemoryActivityRequest,
	MemoryCountsReply,
	MemoryCountsRequest,
} from "./memory-activity.js";

const localId = "0f4f2a0c-8d4e-4c58-9a57-2f6b2f0b0a11";
const batch = "7b3f6d1e-2c4a-4a1b-8f3e-9d0c5a6b7c8d";
const usage = {
	type: "usage",
	key: "turn-1:main:0",
	at: 1_000,
	model: "claude-opus-4-8[1m]",
	agent: false,
	input: 10,
	output: 20,
	cacheRead: 30,
	cacheWrite: 40,
	cost: 0.5,
} as const;
const limit = {
	type: "limit",
	at: 1_000,
	window: "seven_day",
	percent: 101,
	resetsAt: 2_000,
	account: "0123456789abcdef",
} as const;
const commit = {
	type: "commit",
	at: 1_000,
	sha: "a".repeat(40),
	author: "0123456789abcdef",
	nth: 0,
	branch: "feat/beds",
	added: 1,
	removed: 2,
	files: 3,
	subject: "add the beds",
	byClaude: true,
} as const;
const pr = {
	type: "pr",
	at: 1_000,
	number: 12,
	action: "created",
	url: "https://github.com/example-user/garden-planner/pull/12",
} as const;

const ok = (event: unknown) => MemoryActivityEvent.safeParse(event).success;

describe("activity events", () => {
	test("one of each kind is taken", () => {
		for (const event of [usage, limit, commit, pr])
			expect(ok(event)).toBe(true);
	});

	test("a limit of 101 % with a reset is taken, of -1 refused", () => {
		expect(ok(limit)).toBe(true);
		expect(ok({ ...limit, percent: -1 })).toBe(false);
		expect(ok({ ...limit, account: "" })).toBe(true);
		expect(ok({ ...limit, account: "person@example.com" })).toBe(false);
	});

	test("an unknown field is refused", () => {
		for (const event of [usage, limit, commit, pr])
			expect(ok({ ...event, cwd: "/srv/garden-planner" })).toBe(false);
	});

	test("a commit with a file name field is refused", () => {
		expect(ok({ ...commit, fileNames: ["beds.ts"] })).toBe(false);
		expect(ok({ ...commit, sha: "a".repeat(39) })).toBe(false);
		expect(ok({ ...commit, subject: "one\ntwo" })).toBe(false);
		expect(ok({ ...commit, branch: "one\ntwo" })).toBe(false);
	});

	test("a pull request's address is https only", () => {
		expect(ok({ ...pr, url: "http://example.com/pull/1" })).toBe(false);
		expect(ok({ ...pr, url: "javascript:alert(1)" })).toBe(false);
	});

	test("a delivery holds 1 to MEMORY_ACTIVITY_MAX events", () => {
		const request = { v: 1, localId, session: "s-1", events: [usage] };
		expect(MemoryActivityRequest.safeParse(request).success).toBe(true);
		expect(
			MemoryActivityRequest.safeParse({ ...request, events: [] }).success,
		).toBe(false);
		expect(
			MemoryActivityRequest.safeParse({
				...request,
				events: Array(MEMORY_ACTIVITY_MAX + 1).fill(usage),
			}).success,
		).toBe(false);
	});

	test("the reply says what was stored or to stop", () => {
		expect(MemoryActivityReply.safeParse({ stored: 1, known: 0 }).success).toBe(
			true,
		);
		expect(
			MemoryActivityReply.safeParse({ stop: true, answer: "no" }).success,
		).toBe(true);
	});
});

describe("counts of folders answered No", () => {
	const hour = 3_600_000 * 5;
	const row = {
		hour,
		model: "claude-sonnet-5-6",
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
	};
	const request = { v: 1, batch, hours: [row] };

	test("hour, model and four counts are taken", () => {
		expect(MemoryCountsRequest.safeParse(request).success).toBe(true);
		expect(MemoryCountsReply.safeParse({ stored: true }).success).toBe(true);
		expect(MemoryCountsReply.safeParse({ stop: true }).success).toBe(true);
	});

	test("a delivery with a session, folder or any other field is refused", () => {
		for (const extra of [
			{ localId },
			{ session: "s-1" },
			{ folder: "~/work" },
			{ costUsd: 1 },
		]) {
			expect(
				MemoryCountsRequest.safeParse({ ...request, ...extra }).success,
			).toBe(false);
			expect(
				MemoryCountsRequest.safeParse({
					...request,
					hours: [{ ...row, ...extra }],
				}).success,
			).toBe(false);
		}
	});

	test("only a full hour, and only the name of a Claude model or other", () => {
		const one = (change: object) =>
			MemoryCountsRequest.safeParse({
				...request,
				hours: [{ ...row, ...change }],
			}).success;
		expect(one({ hour: hour + 1 })).toBe(false);
		expect(one({ model: "other" })).toBe(true);
		expect(one({ model: "claude-opus-5-6[1m]" })).toBe(true);
		expect(one({ model: "gateway/acme-internal-model" })).toBe(false);
		expect(one({ model: "claude for garden-planner" })).toBe(false);
	});
});
