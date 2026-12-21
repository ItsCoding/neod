import { createMockVm } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { makeRig, type Rig } from "./test-rig.js";

// A machine on another box is not backed up yet (phase 2, milestone 2): it is left out of the backup items and a run is refused with
// a clear text, instead of copying disks that are not on this server.

let rig: Rig | undefined;
afterEach(() => {
	rig?.dispose();
	rig = undefined;
});

/** The mock host with `haos` on another box. */
function vmWithRemoteHaos() {
	const vm = createMockVm();
	const get = vm.get.bind(vm);
	const list = vm.list.bind(vm);
	const box = "box-00000b02";
	return Object.assign(vm, {
		get: async (name: string) => {
			const found = await get(name);
			return found && name === "haos" ? { ...found, box } : found;
		},
		list: async () =>
			(await list()).map((m) => (m.name === "haos" ? { ...m, box } : m)),
	});
}

describe("backups of a machine on another box", () => {
	test("a run is refused, and nothing is started", async () => {
		rig = await makeRig({ vm: vmWithRemoteHaos() });
		await expect(
			rig.backups.run({
				name: "haos",
				target: { mount: "nas", folder: "neo-backups/vms" },
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.jobs.list({}).filter((j) => j.kind === "vm.backup")).toEqual([]);
	});
});
