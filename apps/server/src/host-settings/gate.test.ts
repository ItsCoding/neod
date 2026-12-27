import { describe, expect, test, vi } from "vitest";
import type { Context } from "../context.js";
import { procedure, router } from "../trpc.js";
import {
	type CutDeps,
	cutSources,
	HOLDING_TEXT,
	holdJobs,
	RestartGate,
} from "./gate.js";

const quiet: CutDeps = {
	jobs: { cutByRestart: () => [] },
};

/** The first reason the gate gives with these services. */
function reason(deps: Partial<CutDeps>): string | null {
	const gate = new RestartGate();
	for (const source of cutSources({ ...quiet, ...deps })) gate.add(source);
	return gate.running();
}

describe("what a restart of neod would cut off", () => {
	test("nothing on a quiet server", () => {
		expect(reason({})).toBeNull();
		expect(
			reason({
				boxes: { underWay: () => null },
				machines: { busyWith: () => null },
				workers: [{ busyWith: () => null }],
				assistant: { answering: () => false },
				drop: { underWay: () => false },
				hwcheck: () => null,
			}),
		).toBeNull();
	});

	test.each<[string, Partial<CutDeps>, RegExp]>([
		[
			"a job",
			{ jobs: { cutByRestart: () => [{ kind: "vuln.scan", target: "web" }] } },
			/a job would be cut off \(vuln.scan, web\).*cancel it where you started it/i,
		],
		[
			"a box being set up",
			{ boxes: { underWay: () => "setup" as const } },
			/second box is being set up/i,
		],
		[
			"a box being updated",
			{ boxes: { underWay: () => "update" as const } },
			/box is being updated/i,
		],
		[
			"a machine operation",
			{ machines: { busyWith: () => "haos" } },
			/machine is being worked on \(haos\)/i,
		],
		[
			"a stack or image operation",
			{ workers: [{ busyWith: () => "stack:web" }] },
			/stack or an image is being worked on/i,
		],
		[
			"an answer of the Assistant",
			{ assistant: { answering: () => true } },
			/Assistant is answering/,
		],
		[
			"an upload of Drop",
			{ drop: { underWay: () => true } },
			/Drop is receiving or moving an upload/,
		],
		[
			"a hardware check",
			{ hwcheck: () => "A hardware check is running" },
			/hardware check/,
		],
		[
			"a drive being formatted",
			{ disks: { busy: () => "A disk is being set up or formatted." } },
			/being set up or formatted/,
		],
	])("%s", (_, deps, said) => {
		expect(reason(deps)).toMatch(said);
	});

	test("nothing is named of an app that the asking network does not see", () => {
		const gate = new RestartGate();
		for (const source of cutSources({
			jobs: {
				cutByRestart: () => [{ kind: "stack.deploy", target: "web" }],
			},
			machines: { busyWith: () => "haos" },
		}))
			gate.add(source);
		// the kind would name the app as well
		expect(gate.running((app) => app !== "docker")).toBe(
			"A job would be cut off. Wait until it is done, or cancel it where you started it.",
		);
		const machine = new RestartGate();
		for (const source of cutSources({
			...quiet,
			machines: { busyWith: () => "haos" },
		}))
			machine.add(source);
		expect(machine.running((app) => app !== "machines")).toBe(
			"A machine is being worked on. Wait until that is done.",
		);
	});

	test("work that is counted while it runs, such as an upload", () => {
		const gate = new RestartGate();
		const first = gate.track("A file is being uploaded.");
		const second = gate.track("A file is being uploaded.");
		first();
		first();
		expect(gate.running()).toBe("A file is being uploaded.");
		second();
		expect(gate.running()).toBeNull();
	});
});

describe("holding new work back", () => {
	test("one change at a time, and released again", () => {
		const gate = new RestartGate();
		const release = gate.hold();
		expect(gate.holding()).toBe(true);
		expect(() => gate.hold()).toThrowError(
			expect.objectContaining({ code: "CONFLICT" }),
		);
		release();
		expect(gate.holding()).toBe(false);
	});

	test("lets go by itself when the restart that was asked for does not come", () => {
		vi.useFakeTimers();
		try {
			const gate = new RestartGate();
			gate.hold();
			gate.openAfter(60_000);
			vi.advanceTimersByTime(59_000);
			expect(gate.holding()).toBe(true);
			vi.advanceTimersByTime(2_000);
			expect(gate.holding()).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	test("starts no job meanwhile, in words the backup scheduler waits on", () => {
		const gate = new RestartGate();
		let guard = (): string | null => null;
		holdJobs(gate, {
			addStartGuard: (g) => {
				guard = g as () => string | null;
				return () => {};
			},
		});
		expect(guard()).toBeNull();
		gate.hold();
		expect(guard()).toBe(`busy: ${HOLDING_TEXT}`);
	});
});

describe("the panel's calls", () => {
	let gate: RestartGate;
	let seen: string | null = null;
	let ran = 0;
	const calls = router({
		files: router({
			copy: procedure.mutation(() => {
				seen = gate.running();
				ran += 1;
			}),
		}),
		disk: router({
			scan: procedure.mutation(() => {
				seen = gate.running();
				ran += 1;
			}),
			list: procedure.query(() => "ok"),
		}),
		auth: router({ confirm: procedure.mutation(() => "ok") }),
	});
	const caller = () => {
		gate = new RestartGate();
		seen = null;
		ran = 0;
		return calls.createCaller({
			services: { restart: gate },
		} as unknown as Context);
	};

	test("a file operation counts while it runs, and no longer", async () => {
		const c = caller();
		await c.files.copy();
		expect(seen).toMatch(/file is being copied, moved or unpacked/i);
		expect(gate.running()).toBeNull();
		await c.disk.scan();
		expect(seen).toBeNull();
	});

	test("nothing new starts while a change is under way; reading and signing in go on", async () => {
		const c = caller();
		gate.hold();
		await expect(c.disk.scan()).rejects.toMatchObject({
			code: "CONFLICT",
			message: HOLDING_TEXT,
		});
		await expect(c.files.copy()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(ran).toBe(0);
		await expect(c.disk.list()).resolves.toBe("ok");
		await expect(c.auth.confirm()).resolves.toBe("ok");
	});
});
