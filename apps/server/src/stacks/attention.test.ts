import { AttentionItem, type Stack } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { AttentionService } from "../attention.js";
import { computeStackAttention } from "./attention.js";
import type { StackService } from "./service.js";

const stack = (over: Partial<Stack>): Stack =>
	({
		id: "aaaaaaaaaaaa",
		name: "demo",
		state: "running",
		restarts10m: 0,
		lastDeploy: null,
		pendingApproval: false,
		...over,
	}) as Stack;

describe("computeStackAttention", () => {
	test("a healthy stack asks for nothing", () => {
		expect(
			computeStackAttention([
				stack({
					lastDeploy: { rev: 1, at: 1, trigger: "manual", result: "succeeded" },
				}),
			]),
		).toEqual([]);
	});

	test("a failed wake and a stack woken too often each give one item", () => {
		const sleep = { state: "asleep" as const, since: 1 };
		const items = computeStackAttention([
			stack({
				name: "polled",
				sleep: { ...sleep, failed: false, wakingTooOften: true },
			}),
			stack({
				name: "broken",
				sleep: { ...sleep, failed: true, wakingTooOften: false },
			}),
			stack({
				name: "quiet",
				sleep: { ...sleep, failed: false, wakingTooOften: false },
			}),
		]);
		expect(items.map((i) => [i.id, i.level, i.href])).toEqual([
			["stack-wake:broken", "error", "/docker/broken/settings"],
			["stack-wake-limit:polled", "warn", "/docker/polled/settings"],
		]);
		for (const item of items)
			expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("a sleep service without a port for its access log gives an error item for each stack that has it on", () => {
		const items = computeStackAttention([
			stack({
				name: "demo",
				sleep: {
					state: "asleep",
					since: 1,
					failed: false,
					wakingTooOften: false,
					problem: true,
				},
			}),
		]);
		expect(items.map((i) => [i.id, i.level])).toEqual([
			["stack-sleep-problem:demo", "error"],
		]);
		for (const item of items)
			expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("crash loop, failed deploy, approval and waiting NAS each give one item with a stable id and a route", () => {
		const items = computeStackAttention([
			stack({ name: "loop", state: "crashloop", restarts10m: 5 }),
			stack({
				name: "bad",
				lastDeploy: { rev: 3, at: 1, trigger: "poll", result: "failed" },
			}),
			stack({ name: "wait", pendingApproval: true }),
			stack({ name: "nas", state: "waiting-nas" }),
		]);
		expect(items.map((i) => i.id)).toEqual([
			"stack-deploy-failed:bad",
			"stack-crashloop:loop",
			"stack-waiting-nas:nas",
			"stack-needs-approval:wait",
		]);
		expect(items.map((i) => i.level)).toEqual([
			"error",
			"error",
			"warn",
			"warn",
		]);
		expect(items[1]?.title).toBe("loop is crash looping");
		// true for a deploy the owner started as much as for one that ran by itself
		expect(items[3]?.detail).toBe(
			"A deploy found a risk in the compose file that you have not approved yet, so neod did not start it. Review it, then approve or leave it.",
		);
		for (const item of items) {
			expect(AttentionItem.safeParse(item).success).toBe(true);
		}
	});

	// The page of a stack is /docker/<name>; each cause opens the tab where its words point (G3 I-1, M-5).
	test("each cause links to the tab of the stack that shows it", () => {
		const items = computeStackAttention([
			stack({ name: "loop", state: "crashloop", restarts10m: 5 }),
			stack({
				name: "bad",
				lastDeploy: { rev: 3, at: 1, trigger: "poll", result: "failed" },
			}),
			stack({ name: "wait", pendingApproval: true }),
			stack({ name: "nas", state: "waiting-nas" }),
		]);
		expect(Object.fromEntries(items.map((i) => [i.id, i.href]))).toEqual({
			"stack-crashloop:loop": "/docker/loop/logs",
			"stack-deploy-failed:bad": "/docker/bad/deployments",
			"stack-needs-approval:wait": "/docker/wait",
			"stack-waiting-nas:nas": "/docker/nas/storage",
		});
	});

	test("a stack name with characters a path escapes is encoded", () => {
		const [item] = computeStackAttention([
			stack({ name: "a b", state: "crashloop", restarts10m: 5 }),
		]);
		expect(item?.href).toBe("/docker/a%20b/logs");
	});

	test("a stack with several causes gives one item per cause", () => {
		const items = computeStackAttention([
			stack({
				state: "crashloop",
				restarts10m: 4,
				pendingApproval: true,
				lastDeploy: { rev: 2, at: 1, trigger: "poll", result: "failed" },
			}),
		]);
		expect(items).toHaveLength(3);
	});
});

describe("AttentionService with stacks", () => {
	test("adds the stacks' items, errors first, and survives a stack list that fails", async () => {
		const stacks = {
			list: async () => [
				stack({ name: "loop", state: "crashloop", restarts10m: 5 }),
			],
		} as unknown as StackService;
		expect(
			(await new AttentionService(undefined, stacks).list()).map((i) => i.id),
		).toEqual(["stack-crashloop:loop"]);
		const broken = {
			list: async () => {
				throw new Error("docker is down");
			},
		} as unknown as StackService;
		expect(await new AttentionService(undefined, broken).list()).toEqual([]);
	});
});
