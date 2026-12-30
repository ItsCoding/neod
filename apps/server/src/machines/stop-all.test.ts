import type { Machine } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { startAgain, stopAll, stopMachinesOf } from "./stop-all.js";

/** Machines that go off when asked to, but for the stubborn ones. */
function rig(names: string[], stubborn: string[] = [], box = "local") {
	const on = new Set(names);
	const calls: string[] = [];
	const service = {
		list: () =>
			names.map((name) => ({
				name,
				box: name.startsWith("far") ? "box2" : "local",
				state: on.has(name) ? "running" : "stopped",
			})) as unknown as Machine[],
		power: async (name: string, action: "shutdown" | "forceOff" | "start") => {
			calls.push(`${action} ${name}`);
			if (action === "start") on.add(name);
			else if (action === "forceOff" || !stubborn.includes(name))
				on.delete(name);
		},
	};
	return { machines: stopMachinesOf(service, box, 5), calls, on };
}
const never = () => new AbortController().signal;

describe("every machine off", () => {
	test("all of this box and none of another, and their names are told first", async () => {
		const { machines, calls, on } = rig(["b", "a", "far"]);
		const said: string[][] = [];
		const out = await stopAll(machines, {
			signal: never(),
			onStopping: (names) => {
				expect(calls).toEqual([]);
				said.push(names);
			},
		});
		expect(out).toEqual({ stopped: ["a", "b"], forced: [] });
		expect(said).toEqual([["a", "b"]]);
		expect([...on]).toEqual(["far"]);
	});

	test("one that does not listen has its power taken away after the time, or when the owner says so", async () => {
		const late = rig(["a", "b"], ["b"]);
		expect(
			await stopAll(late.machines, { signal: never(), timeoutMs: 30 }),
		).toEqual({ stopped: ["a", "b"], forced: ["b"] });
		const now = rig(["a", "b"], ["b"]);
		const force = new AbortController();
		const going = stopAll(now.machines, {
			signal: never(),
			force: force.signal,
		});
		setTimeout(() => force.abort(), 20);
		expect((await going).forced).toEqual(["b"]);
		expect(now.on.size).toBe(0);
	});

	test("a cancel forces nothing off", async () => {
		const { machines, calls } = rig(["a", "b"], ["b"]);
		const stop = new AbortController();
		const going = stopAll(machines, { signal: stop.signal });
		setTimeout(() => stop.abort(), 20);
		expect(await going).toEqual({ stopped: ["a", "b"], forced: [] });
		expect(calls.some((call) => call.startsWith("forceOff"))).toBe(false);
	});
});

describe("on again", () => {
	test("exactly the given ones; one that cannot start is named", async () => {
		const { machines, calls } = rig(["a", "b", "c"]);
		await stopAll(machines, { signal: never() });
		calls.length = 0;
		expect(await startAgain(machines, ["a", "c"])).toEqual({
			started: ["a", "c"],
			failed: [],
			going: [],
		});
		expect(calls).toEqual(["start a", "start c"]);
		const broken = {
			...machines,
			running: () => [],
			power: async () => {
				throw new Error("no room");
			},
		};
		expect((await startAgain(broken, ["b"])).failed).toEqual(["b"]);
	});

	test("one that is still going down is waited for, then started", async () => {
		const { machines, on, calls } = rig(["a"], ["a"]);
		setTimeout(() => on.delete("a"), 20);
		expect((await startAgain(machines, ["a"])).started).toEqual(["a"]);
		expect(calls).toEqual(["start a"]);
	});
});
