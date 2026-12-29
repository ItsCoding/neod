import { afterEach, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { quietSeed } from "../images/seed.js";
import { putSeed, seedImage, seedName } from "../images/seed-volumes.js";
import { FirstStarts } from "./first-start.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// A move takes nothing out of the image library along and empties the CD drives. The CD of the first start is made again on the new box,
// before the machine starts there.

let m: MoveRig;
afterEach(() => m?.dispose());

const drives = async (vm: MoveRig["src"]) =>
	(await vm.get(MV))?.cdroms.map((cd) => cd.image?.volume ?? null);

async function withCd() {
	m = await moveRig();
	const quiet = seedName(m.uuid);
	await putSeed(m.src, quiet, quietSeed({ uuid: m.uuid, name: MV }));
	await m.src.setCdrom(MV, null, seedImage(m.uuid));
	await m.rig.machines.refresh();
	const starts = new FirstStarts({
		db: m.rig.db,
		clock: () => m.rig.now.value,
		machines: m.rig.machines,
	});
	starts.expect({
		machineUuid: m.uuid,
		box: m.srcBox,
		kind: "first",
		way: "cloud-init",
		state: "confirmed",
	});
	return { quiet, starts };
}

test("a moved machine has its first-start CD on the new box when it starts there", async () => {
	const { quiet, starts } = await withCd();
	let atArrival: string | undefined;
	m.deps.arrived = async ({ uuid, name }, box) => {
		atArrival = (await m.dst.get(name))?.state;
		await starts.arrived(uuid, name, box);
	};
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view, view.message).toMatchObject({ state: "succeeded" });
	expect(atArrival).toBe("stopped");
	expect(await drives(m.dst)).toEqual([quiet]);
	expect(starts.row(m.uuid)?.box).toBe(m.dstBox);
});

test("a CD that cannot be made there does not stop the move", async () => {
	await withCd();
	m.deps.arrived = async () => {
		throw new Error("the library is full");
	};
	const { jobId } = await m.move();
	expect(await finished(m.rig.jobs, jobId)).toMatchObject({
		state: "succeeded",
	});
	expect(m.rig.jobs.logLines(jobId, 0, 500, true).lines.join("\n")).toContain(
		"the library is full",
	);
});
