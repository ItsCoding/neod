import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { localTarget, remoteTarget } from "./target.js";

const RUN = "0123456789abcdef";
const idle = {
	state: "idle",
	run: null,
	part: null,
	percent: 0,
	message: "",
	startedAt: null,
	endedAt: null,
	missing: [],
	report: null,
};

describe("localTarget", () => {
	test("passes the four operations to the helper with fixed names and the given arguments", async () => {
		const seen: Array<[string, unknown]> = [];
		const target = localTarget({
			call: (async (op: string, args: unknown) => {
				seen.push([op, args]);
				return op === "hwcheck.status" ? idle : { ok: true };
			}) as never,
		});
		const args = {
			run: RUN,
			parts: ["cpu" as const],
			disk: "quick" as const,
			install: false,
		};
		await target.start(args);
		await target.status();
		await target.cancel();
		await target.smart();
		expect(seen).toEqual([
			["hwcheck.start", args],
			["hwcheck.status", {}],
			["hwcheck.cancel", {}],
			["smart.read", {}],
		]);
	});
});

describe("remoteTarget", () => {
	test("sends the helper operation through the agent and checks what comes back", async () => {
		const sent: unknown[] = [];
		const target = remoteTarget({
			call: (async (name: string, params: unknown) => {
				sent.push([name, params]);
				return idle;
			}) as never,
		});
		await expect(target.status()).resolves.toMatchObject({ state: "idle" });
		expect(sent).toEqual([["helper.call", { op: "hwcheck.status", args: {} }]]);
	});

	test("an answer that is not what the operation returns is UNAVAILABLE and carries nothing of it", async () => {
		const target = remoteTarget({
			call: (async () => ({ state: "weird", secret: "hunter2" })) as never,
		});
		const error = await target.status().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect((error as NeoError).code).toBe("UNAVAILABLE");
		expect((error as Error).message).not.toContain("hunter2");
	});

	test("an error of the box passes on", async () => {
		const target = remoteTarget({
			call: (async () => {
				throw new NeoError("CONFLICT", "A hardware check is already running");
			}) as never,
		});
		await expect(
			target.start({
				run: RUN,
				parts: ["cpu"],
				disk: "quick",
				install: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
