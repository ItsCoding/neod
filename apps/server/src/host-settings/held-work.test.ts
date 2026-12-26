// A change of the zone or the name ends in a restart of neod and is refused while something is under way. A move of a machine
// runs as a job in a unit of its own, which a restart does not cut; the machine it works on is what stands in the way.
import { afterEach, describe, expect, test } from "vitest";
import { type MoveRig, MV, moveRig } from "../machines/move-rig.js";
import { cutSources, RestartGate } from "./gate.js";

let m: MoveRig;
afterEach(async () => {
	await m.dispose();
});

describe("what runs while neod would restart: a move of a machine", () => {
	test("is named until the job is over", async () => {
		m = await moveRig();
		const restart = new RestartGate();
		for (const source of cutSources({
			// as on a server, where the job has a unit of its own
			jobs: { cutByRestart: () => [] },
			machines: m.rig.machines,
		}))
			restart.add(source);
		expect(restart.running()).toBeNull();

		const commit = m.dstHelper.hold("commit");
		const { jobId } = await m.move();
		await commit.reached;
		expect(restart.running()).toContain(`(${MV})`);

		commit.release();
		await m.rig.jobs.ended(jobId);
		await expect.poll(() => restart.running()).toBeNull();
	});
});
