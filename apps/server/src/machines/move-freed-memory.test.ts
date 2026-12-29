import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// A machine that arrives on the other box is defined there anew: it gives freed memory back from its first start there on.

let m: MoveRig;
afterEach(() => m.dispose());

describe("a moved machine and the memory it frees", () => {
	test("one from before the setting gets it; the kept original stays as it was", async () => {
		m = await moveRig({ running: true });
		m.src.setFreedMemory(MV, "unset");
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.dst.get(MV)).toMatchObject({
			state: "running",
			freedMemory: { now: true, next: true },
			pendingRestart: [],
		});
		expect(m.rig.machines.originals.get(m.uuid)?.xml).not.toContain(
			"freePageReporting",
		);
	});

	test("the owner's off goes with it", async () => {
		m = await moveRig();
		m.src.setFreedMemory(MV, "off");
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.dst.dumpXml(MV)).toContain("freePageReporting='off'");
	});
});
