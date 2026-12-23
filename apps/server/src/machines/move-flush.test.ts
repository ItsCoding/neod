import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// m-D of the reviews of milestone 3: before the original is given up, both boxes say that what the move wrote is on their disks. A box
// that reports an error, or does not answer in time, ends the move before the retire: the original stays and starts again at once.

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
/** The driver of the target as the panel calls it (box 2's is the client of its agent). */
const targetSide = (rig: MoveRig) =>
	rig.dst === rig.local ? rig.dst : rig.box.driver;
const sourceSide = (rig: MoveRig) =>
	rig.src === rig.local ? rig.src : rig.box.driver;

function replace(
	vm: object,
	method: string,
	fn: (...args: unknown[]) => Promise<unknown>,
): void {
	(vm as Record<string, unknown>)[method] = fn;
}

function spy(vm: object, method: string, seen: unknown[][]): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	target[method] = async (...args: unknown[]) => {
		seen.push(args);
		return real(...args);
	};
}

describe("m-D: the disks are written on both boxes before the original is retired", () => {
	test("both boxes are flushed, on the machine storage only, after the copy and before the row says `moving`", async () => {
		m = await moveRig();
		const order: string[] = [];
		const states = () => m.rig.machines.originals.get(m.uuid)?.state ?? null;
		for (const [side, label] of [
			[targetSide(m), "target"],
			[sourceSide(m), "source"],
		] as const) {
			const real = (side as { flushPool: (...a: unknown[]) => Promise<void> })
				.flushPool;
			replace(side, "flushPool", async (...args: unknown[]) => {
				order.push(`${label} ${String(args[0])} ${states()}`);
				return real.apply(side, args);
			});
		}
		const retired: unknown[][] = [];
		spy(sourceSide(m), "retire", retired);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(order).toEqual(["target neo-vms copying", "source neo-vms copying"]);
		expect(retired).toHaveLength(1);
	});

	test("the target reports a write error: the move ends before the retire, the original runs again at once", async () => {
		m = await moveRig({ running: true });
		replace(targetSide(m), "flushPool", async () => {
			throw new NeoError(
				"UNAVAILABLE",
				"The box could not write the disks to its storage (sync: Input/output error)",
			);
		});
		const retired: unknown[][] = [];
		spy(sourceSide(m), "retire", retired);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			/box 2 could not confirm that the disks are written .*so the machine stays where it is/,
		);
		expect(retired).toHaveLength(0);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect((await m.src.volumes("neo-vms")).map((v) => v.name)).toEqual([DISK]);
	});

	test("the target never confirms: the panel does not wait for ever, and the original runs again", async () => {
		m = await moveRig({ running: true });
		m.deps.flushWaitMs = 40;
		replace(targetSide(m), "flushPool", () => new Promise<never>(() => {}));
		const retired: unknown[][] = [];
		spy(sourceSide(m), "retire", retired);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			/box 2 did not confirm within 1 minute that the disks are written, so the machine stays where it is/,
		);
		expect(retired).toHaveLength(0);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
	});

	test("box 1 (the source) cannot flush: the same, nothing is retired", async () => {
		m = await moveRig();
		replace(sourceSide(m), "flushPool", async () => {
			throw new NeoError("UNAVAILABLE", "sync is not installed");
		});
		const retired: unknown[][] = [];
		spy(sourceSide(m), "retire", retired);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/box 1 could not confirm/);
		expect(retired).toHaveLength(0);
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("the other direction (box 2 to box 1) flushes both too", async () => {
		m = await moveRig({ onBox2: true });
		const seen: unknown[][] = [];
		spy(targetSide(m), "flushPool", seen);
		spy(sourceSide(m), "flushPool", seen);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(seen.map((a) => a[0])).toEqual(["neo-vms", "neo-vms"]);
	});
});
