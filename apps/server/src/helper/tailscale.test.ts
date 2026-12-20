import { HELPER_OPS, helperOpTimeoutMs, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { ChildCall, RunChild } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import { createTailscaleModule } from "./tailscale.js";

/** A stand-in for `runChild` that records every call and answers like the CLI. */
function rig(answer: { code?: number | null; stderr?: string } = {}) {
	const calls: ChildCall[] = [];
	const run: RunChild = async (call) => {
		calls.push(call);
		return {
			code: "code" in answer ? (answer.code ?? null) : 0,
			stdout: "",
			stderr: answer.stderr ?? "",
		};
	};
	const module = createTailscaleModule({ bin: "/usr/bin/tailscale", run });
	const set = (routes: string[]) =>
		module.ops["tailscale.routes.set"]({ routes });
	return { calls, set, module };
}

describe("tailscale.routes.set", () => {
	test("a good list runs the fixed argv and nothing else", async () => {
		const { calls, set } = rig();
		await expect(
			set(["192.168.1.20/32", "192.168.1.32/29", "192.168.1.0/24"]),
		).resolves.toEqual({ ok: true });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			file: "/usr/bin/tailscale",
			args: [
				"set",
				"--advertise-routes=192.168.1.20/32,192.168.1.32/29,192.168.1.0/24",
			],
			timeoutMs: 15_000,
		});
	});

	test("an empty list clears the routes", async () => {
		const { calls, set } = rig();
		await expect(set([])).resolves.toEqual({ ok: true });
		expect(calls[0]?.args).toEqual(["set", "--advertise-routes="]);
	});

	test("the real binary is the default and the run has no shell-ish input", async () => {
		const calls: ChildCall[] = [];
		const module = createTailscaleModule({
			run: async (call) => {
				calls.push(call);
				return { code: 0, stdout: "" };
			},
		});
		await module.ops["tailscale.routes.set"]({ routes: ["10.0.0.0/8"] });
		expect(calls[0]?.file).toBe("/usr/bin/tailscale");
		expect(calls[0]?.args).toEqual(["set", "--advertise-routes=10.0.0.0/8"]);
	});

	test.each([
		["a public address", ["8.8.8.8/32"]],
		["the default route", ["0.0.0.0/0"]],
		["a prefix shorter than /8", ["10.0.0.0/7"]],
		["a range that leaves RFC 1918", ["172.16.0.0/11"]],
		["a CGNAT range", ["100.64.0.0/10"]],
		["host bits set", ["192.168.1.1/24"]],
		["a bare address", ["192.168.1.20"]],
		["IPv6", ["fd00::/64"]],
		["a space", ["192.168.1.0/24 "]],
		["a comma list in one entry", ["192.168.1.0/24,8.8.8.8/32"]],
		["an option smuggled in", ["--accept-routes"]],
		["a duplicate", ["192.168.1.20/32", "192.168.1.20/32"]],
		[
			"21 routes",
			Array.from({ length: 21 }, (_, i) => `192.168.1.${i + 1}/32`),
		],
		["one good and one bad", ["192.168.1.20/32", "8.8.8.8/32"]],
	])("%s is INVALID and runs nothing", async (_name, routes) => {
		const { calls, set } = rig();
		await expect(set(routes)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("20 routes are fine", async () => {
		const { calls, set } = rig();
		await set(Array.from({ length: 20 }, (_, i) => `192.168.1.${i + 1}/32`));
		expect(calls).toHaveLength(1);
	});

	test("a failing CLI is UNAVAILABLE with the first line of stderr, cut to 200 characters", async () => {
		const { set } = rig({
			code: 1,
			stderr: `failed to connect to local tailscaled\nsecond line\n`,
		});
		await expect(set(["192.168.1.20/32"])).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"Tailscale did not take the routes: failed to connect to local tailscaled",
		});
		const long = rig({ code: 1, stderr: `${"x".repeat(500)}\n` });
		const error = await long.set([]).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect((error as NeoError).message).toBe(
			`Tailscale did not take the routes: ${"x".repeat(200)}`,
		);
	});

	test("a Warning: line is skipped for the line that says why; only warnings fall back to the first line", async () => {
		const { set } = rig({
			code: 1,
			stderr:
				"Warning: client version 1.78 != tailscaled server version 1.76\n\nfailed to connect to local tailscaled\n",
		});
		await expect(set([])).rejects.toMatchObject({
			message:
				"Tailscale did not take the routes: failed to connect to local tailscaled",
		});
		const onlyWarnings = rig({
			code: 1,
			stderr: "WARNING: UDP GRO forwarding is suboptimal\nWarning: second\n",
		});
		await expect(onlyWarnings.set([])).rejects.toMatchObject({
			message:
				"Tailscale did not take the routes: WARNING: UDP GRO forwarding is suboptimal",
		});
	});

	test("control characters of stderr are not passed on, and an empty stderr leaves no colon", async () => {
		const { set } = rig({ code: 1, stderr: "bad\u0007 thing\u001b[0m\n" });
		await expect(set([])).rejects.toMatchObject({
			message: "Tailscale did not take the routes: bad  thing [0m",
		});
		const silent = rig({ code: 2, stderr: "" });
		await expect(silent.set([])).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Tailscale did not take the routes",
		});
	});

	test("a program that was killed (no exit code) is a failure too", async () => {
		const { set } = rig({ code: null });
		await expect(set([])).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("asks the runner for a little stderr and a small answer", async () => {
		const { calls, set } = rig();
		await set([]);
		expect(calls[0]?.stderrBytes).toBeGreaterThan(0);
		expect(calls[0]?.stderrBytes).toBeLessThanOrEqual(4096);
		expect(calls[0]?.maxOutputBytes).toBeLessThanOrEqual(64 * 1024);
	});
});

describe("tailscale.routes.set in the helper", () => {
	test("is registered, answers { ok: true } and has its own timeout", async () => {
		const calls: ChildCall[] = [];
		const ops = createOps({
			...defaultOpsDeps(() => "1.2.3"),
			tailscale: {
				run: async (call) => {
					calls.push(call);
					return { code: 0, stdout: "" };
				},
			},
		});
		const out = await runOp(ops, "tailscale.routes.set", {
			routes: ["192.168.1.20/32"],
		});
		expect(out.result).toEqual({ ok: true });
		expect(calls[0]?.args).toEqual([
			"set",
			"--advertise-routes=192.168.1.20/32",
		]);
		expect(HELPER_OPS["tailscale.routes.set"].timeoutMs).toBe(20_000);
		expect(helperOpTimeoutMs("tailscale.routes.set")).toBe(20_000);
	});

	test("the args schema refuses extra keys, a long entry and more than 20", async () => {
		const schema = HELPER_OPS["tailscale.routes.set"].args;
		expect(schema.safeParse({ routes: [], extra: 1 }).success).toBe(false);
		expect(schema.safeParse({ routes: ["x".repeat(19)] }).success).toBe(false);
		expect(
			schema.safeParse({ routes: Array(21).fill("10.0.0.0/8") }).success,
		).toBe(false);
		expect(schema.safeParse({ routes: ["10.0.0.0/8"] }).success).toBe(true);
	});

	test("the helper's own check runs before anything is started, even past the schema", async () => {
		const calls: ChildCall[] = [];
		const ops = createOps({
			...defaultOpsDeps(() => "1.2.3"),
			tailscale: {
				run: async (call) => {
					calls.push(call);
					return { code: 0, stdout: "" };
				},
			},
		});
		await expect(
			runOp(ops, "tailscale.routes.set", { routes: ["8.8.8.8/32"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
	});
});
