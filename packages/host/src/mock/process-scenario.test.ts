import { ProcSampleResult } from "@neo/shared";
import { expect, test } from "vitest";
import { createProcessScenario } from "./process-scenario.js";

test("the scripted scene: counters only rise, immich reads while it is busy and rests after", () => {
	let now = 1_700_000_000_000;
	const scene = createProcessScenario(() => now);
	const immich = () => {
		const out = ProcSampleResult.parse(scene.sample([4181]));
		const row = out.processes.find((p) => p.pid === 4181);
		if (!row?.io) throw new Error("no immich-server");
		return { read: row.io.readBytes, ticks: row.ticks, out };
	};
	const seen: string[] = [];
	const reads: number[] = [];
	let before = immich();
	for (let second = 0; second < 180; second += 5) {
		seen.push(scene.phase());
		now += 5000;
		const after = immich();
		expect(after.read).toBeGreaterThanOrEqual(before.read);
		expect(after.ticks).toBeGreaterThanOrEqual(before.ticks);
		reads.push(after.read - before.read);
		before = after;
	}
	expect([...new Set(seen)]).toEqual(["busy", "unnamed", "idle"]);
	// 5 s of 12 MiB/s in the busy phase, nothing in the idle one
	expect(reads[0]).toBe(60 * 1024 * 1024);
	expect(reads[15]).toBe(0);
	expect(before.out.details).toMatchObject([
		{ pid: 4181, command: "node /usr/src/app/server/dist/main.js" },
	]);
});
