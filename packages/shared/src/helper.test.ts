import { describe, expect, test } from "vitest";
import {
	HELPER_DEFAULT_TIMEOUT_MS,
	HELPER_OPS,
	type HelperOp,
	helperClientTimeoutMs,
	helperOpTimeoutMs,
	helperProgressSchema,
} from "./helper.js";

describe("operation timers", () => {
	test("an operation without its own timer has none declared; the client waits for the default plus a margin", () => {
		expect(helperOpTimeoutMs("helper.ping")).toBeUndefined();
		expect(helperClientTimeoutMs("helper.ping")).toBe(
			HELPER_DEFAULT_TIMEOUT_MS + 5000,
		);
	});

	test("a declared timer is the server's kill timer and the client waits a margin longer", () => {
		const ops = {
			"slow.op": { args: HELPER_OPS["helper.ping"].args, timeoutMs: 120_000 },
		};
		expect(helperOpTimeoutMs("slow.op" as HelperOp, ops)).toBe(120_000);
		expect(helperClientTimeoutMs("slow.op" as HelperOp, ops)).toBe(125_000);
	});

	test("every declared timer in the allow-list is a positive whole number of at most an hour (disk.scan: a NAS walk lasts 2 hours, so at most 3; system-move.erase-old: a zero fill of a big disk lasts hours, so at most 24; datadisk.attach: the checks of a big disk, so at most 2; machine.disk.fetch and docker.store.copy: a copy of a big disk, so at most 24)", () => {
		for (const op of Object.keys(HELPER_OPS) as HelperOp[]) {
			const ms = helperOpTimeoutMs(op);
			if (ms === undefined) continue;
			const cap =
				op === "system-move.erase-old" ||
				op === "machine.disk.fetch" ||
				op === "docker.store.copy"
					? 24 * 3_600_000
					: op === "disk.scan"
						? 3 * 3_600_000
						: op === "datadisk.attach"
							? 2 * 3_600_000
							: 3_600_000;
			expect(Number.isInteger(ms) && ms > 0 && ms <= cap, op).toBe(true);
		}
	});
});

describe("the auto-update operations", () => {
	const UUID = "6f1c1d0e-5b7a-4c1e-9d55-0a1b2c3d4e5f";
	const args = (op: HelperOp) => HELPER_OPS[op].args;

	test("apt.upgrade.list takes 1 to 2000 distinct, plain package names and nothing else", () => {
		const schema = args("apt.upgrade.list");
		expect(schema.safeParse({ packages: ["curl", "libssl3t64"] }).success).toBe(
			true,
		);
		expect(schema.safeParse({ packages: [] }).success).toBe(false);
		expect(schema.safeParse({ packages: ["curl", "curl"] }).success).toBe(
			false,
		);
		expect(schema.safeParse({ packages: ["-y"] }).success).toBe(false);
		expect(schema.safeParse({ packages: ["curl bash"] }).success).toBe(false);
		expect(schema.safeParse({ packages: ["a*"] }).success).toBe(false);
		expect(
			schema.safeParse({
				packages: Array.from({ length: 2001 }, (_, i) => `p${i}`),
			}).success,
		).toBe(false);
		expect(
			schema.safeParse({
				packages: Array.from({ length: 2000 }, (_, i) => `p${i}`),
			}).success,
		).toBe(true);
		expect(schema.safeParse({ packages: ["curl"], extra: 1 }).success).toBe(
			false,
		);
	});

	test("the needrestart operations take no arguments", () => {
		for (const op of [
			"apt.needrestart.list",
			"apt.needrestart.restart",
		] as const) {
			expect(args(op).safeParse({}).success, op).toBe(true);
			expect(args(op).safeParse({ x: 1 }).success, op).toBe(false);
		}
	});

	test("bundle.create wants a lower-case uuid; bundle.prune a list of them", () => {
		const create = args("autoupdate.bundle.create");
		expect(create.safeParse({ runId: UUID }).success).toBe(true);
		for (const runId of [
			"",
			"..",
			"../x",
			UUID.toUpperCase(),
			`${UUID}/x`,
			"6f1c1d0e5b7a4c1e9d550a1b2c3d4e5f",
		])
			expect(create.safeParse({ runId }).success, runId).toBe(false);
		const prune = args("autoupdate.bundle.prune");
		expect(prune.safeParse({ keep: [] }).success).toBe(true);
		expect(prune.safeParse({ keep: [UUID] }).success).toBe(true);
		expect(prune.safeParse({ keep: ["x"] }).success).toBe(false);
		expect(prune.safeParse({}).success).toBe(false);
	});

	test("the answers have the documented shape", () => {
		expect(
			HELPER_OPS["autoupdate.bundle.create"].result.safeParse({
				dir: "/var/lib/neo-apt/auto-update/x",
				packages: [{ name: "curl", version: "8.14.1-2" }],
			}).success,
		).toBe(true);
		expect(
			HELPER_OPS["autoupdate.bundle.prune"].result.safeParse({ removed: 2 })
				.success,
		).toBe(true);
	});
});

describe("progress lines", () => {
	test("only disk.scan (bytes, entries and a folder) and the erase of the old system disk (a step and bytes) report progress", () => {
		const schema = helperProgressSchema("disk.scan");
		expect(
			schema?.safeParse({ bytes: 5, entries: 2, folder: "/var" }).success,
		).toBe(true);
		expect(
			schema?.safeParse({ bytes: -1, entries: 2, folder: "/var" }).success,
		).toBe(false);
		expect(
			schema?.safeParse({ bytes: 1, entries: 2, folder: "x".repeat(301) })
				.success,
		).toBe(false);
		expect(
			schema?.safeParse({ bytes: 1, entries: 2, folder: "", extra: 1 }).success,
		).toBe(false);
		for (const op of Object.keys(HELPER_OPS) as HelperOp[])
			if (
				![
					"disk.scan",
					"system-move.erase-old",
					"datadisk.erase",
					"datadisk.attach",
					"machine.disk.fetch",
					"docker.store.copy",
				].includes(op)
			)
				expect(helperProgressSchema(op), op).toBeUndefined();
		expect(
			helperProgressSchema("machine.disk.fetch")?.safeParse({
				writtenBytes: 5,
				path: "/mnt/x",
			}).success,
		).toBe(false);
		// no name out of an image either
		expect(
			helperProgressSchema("docker.store.copy")?.safeParse({
				step: "copy",
				writtenBytes: 5,
				file: "x",
			}).success,
		).toBe(false);
		// Data disks report only which of their steps they are at.
		expect(
			helperProgressSchema("datadisk.attach")?.safeParse({ step: "connect" })
				.success,
		).toBe(true);
		expect(
			helperProgressSchema("datadisk.erase")?.safeParse({
				step: "erase",
				name: "x",
			}).success,
		).toBe(false);
		const erase = helperProgressSchema("system-move.erase-old");
		expect(
			erase?.safeParse({ step: "Writing zeros", bytes: 5, total: 10 }).success,
		).toBe(true);
		expect(
			erase?.safeParse({ step: "x", bytes: 5, total: 10, extra: 1 }).success,
		).toBe(false);
	});
});
