import { existsSync, readdirSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { finished, makeRig, type Rig } from "./test-rig.js";

// libvirt's `vol-download` says only "cannot receive data from volume <name>" whatever went wrong on the way, and a write error
// into the staging folder (the disk is full) is one of those. A first backup of a 130 GB disk failed with exactly that line, after
// 52 minutes, and the owner could not tell the full disk from a broken stream.

const WIN = "win11-desktop";
const VIRSH_LINE = "cannot receive data from volume neo-backup-abc-sda.qcow2";

let rig: Rig;
afterEach(() => rig.dispose());

async function failedMove(
	room: number,
	route: "repository" | "folder" = "repository",
) {
	rig = await makeRig({
		restic: route === "repository",
		jobFreeBytes: async () => room,
	});
	vi.spyOn(rig.vm, "downloadVolume").mockRejectedValue(
		new NeoError("INTERNAL", VIRSH_LINE),
	);
	const started = await rig.backups.run({
		name: WIN,
		...(route === "folder"
			? { target: { mount: "nas", folder: "neo-backups/vms" } }
			: {}),
	});
	return finished(rig.jobs, started.jobId);
}

describe("a disk that is moved to the staging folder and fails", () => {
	test("on a full disk the job says that the disk is full", async () => {
		const view = await failedMove(3 * 2 ** 20);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/disk is full|ran out of space/i);
		expect(view.message).toMatch(/3\.0 MB free/);
		expect(view.message).toContain(VIRSH_LINE);
	});

	test("with room left the message stays libvirt's and points at its log", async () => {
		const view = await failedMove(50 * 2 ** 30);
		expect(view.state).toBe("failed");
		expect(view.message).toContain(VIRSH_LINE);
		expect(view.message).not.toMatch(/disk is full|ran out of space/i);
		expect(view.message).toMatch(/libvirt/i);
	});

	test("on the repository route the advice names this host, on the folder route the NAS share", async () => {
		const staged = await failedMove(3 * 2 ** 20);
		expect(staged.message).toMatch(/Free up space on this host/);
		expect(staged.message).not.toMatch(/NAS share/);
		rig.dispose();
		const folder = await failedMove(3 * 2 ** 20, "folder");
		expect(folder.state).toBe("failed");
		expect(folder.message).toMatch(
			/Free up space on the NAS share the backup is written to/,
		);
		expect(folder.message).not.toMatch(/on this host/);
	});

	test("the pool copy and the staging folder are gone afterwards", async () => {
		const view = await failedMove(3 * 2 ** 20);
		expect(view.state).toBe("failed");
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
		expect(await rig.vm.volumes("neo-vms")).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: expect.stringMatching(/^neo-backup-/),
				}),
			]),
		);
	});
});
