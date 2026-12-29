import type { DriveList } from "@neo/shared";
import { driveLayoutDigest } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { createMockHelper } from "./helper.js";

const rig = async () => {
	const helper = createMockHelper({ dataStepMs: 0 });
	const list: DriveList = await helper.call("disk.drives", {});
	const spare = list.drives.find((d) => d.path === "/dev/sdb");
	if (!spare) throw new Error("no spare drive");
	await helper.call("datadisk.attach", {
		driveId: spare.id,
		expect: driveLayoutDigest(spare),
		partition: spare.partitions[0]?.path ?? "",
		uuid: spare.partitions[0]?.uuid ?? "",
		slot: "disk1",
		diskId: "c".repeat(32),
		takeOver: false,
	});
	const move = async (place: "system" | "disk1") => {
		await helper.call("docker.store.stop", {});
		await helper.call("docker.store.copy", { place });
		await helper.call("docker.store.switch", { place });
		await helper.call("docker.store.start", {});
	};
	return { helper, move };
};

describe("Docker's store on the mock host", () => {
	it("moves to a disk and leaves a copy, and the disk is not taken away under it", async () => {
		const { helper, move } = await rig();
		expect(await helper.call("docker.store.status", {})).toMatchObject({
			place: "system",
			running: true,
			copies: [],
		});
		await move("disk1");
		expect(await helper.call("docker.store.status", {})).toMatchObject({
			place: "disk1",
			running: true,
			inPlace: true,
			copies: ["system"],
		});
		for (const op of ["datadisk.stop", "datadisk.detach"] as const)
			await expect(helper.call(op, { slot: "disk1" })).rejects.toThrow(
				/Docker's images are on this disk/,
			);
		await expect(
			helper.call("docker.store.remove", { place: "disk1" }),
		).rejects.toThrow(/Docker uses/);
		await helper.call("docker.store.remove", { place: "system" });
		await move("system");
		await helper.call("datadisk.stop", { slot: "disk1" });
	});

	it("refuses to copy while Docker runs, and to switch to what was not copied", async () => {
		const { helper } = await rig();
		await expect(
			helper.call("docker.store.copy", { place: "disk1" }),
		).rejects.toThrow(/still runs/);
		await helper.call("docker.store.stop", {});
		await expect(
			helper.call("docker.store.switch", { place: "disk1" }),
		).rejects.toThrow(/no whole copy/);
	});
});
