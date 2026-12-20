import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createVmExportRemoveJob } from "../jobs/kinds/vm-export-remove.js";
import type { JobImpl } from "../jobs/service.js";
import { finished, makeRig, type Rig } from "./test-rig.js";
import { deleteUnencrypted, listUnencrypted } from "./unencrypted.js";

const WIN = "win11-desktop";
const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;

let rig: Rig;
let nasDir: string;

function deps() {
	return {
		backups: rig.backups,
		nasFolder: async () => nasDir,
		nasLabel: (dir: string) => dir.replace(`${rig.base}/mnt/`, ""),
		jobs: rig.jobs,
	};
}

beforeEach(async () => {
	rig = await makeRig();
	rig.jobs.register(
		createVmExportRemoveJob({
			nas: { roots: [join(rig.base, "mnt")], forbidden: [] },
		}) as JobImpl<unknown>,
	);
	nasDir = join(rig.base, "mnt", "nas", "images");
	mkdirSync(nasDir, { recursive: true });
});
afterEach(() => rig.dispose());

const exportFile = (name: string, size = 10) => {
	writeFileSync(join(nasDir, name), "x".repeat(size));
	utimesSync(join(nasDir, name), 1_800_000_000, 1_800_000_000);
};

describe("the list of unencrypted copies", () => {
	test("has the old VM backup folders and the export images, not the ISOs", async () => {
		const started = await rig.backups.run({ name: WIN, target: TARGET });
		await finished(rig.jobs, started.jobId);
		exportFile("haos-vda-20261030-1432.vmdk", 123);
		exportFile("debian-13.iso");
		exportFile("notes.txt");
		const list = await listUnencrypted(deps());
		expect(list.map((c) => [c.kind, c.id])).toEqual(
			expect.arrayContaining([
				["vm-backup", started.backupId],
				["export", "haos-vda-20261030-1432.vmdk"],
			]),
		);
		expect(list).toHaveLength(2);
		const exported = list.find((c) => c.kind === "export");
		expect(exported).toMatchObject({ bytes: 123, where: "nas/images" });
		expect(list.find((c) => c.kind === "vm-backup")?.where).toMatch(
			/^nas\/neo-backups\/vms\//,
		);
	});

	test("a backup that is a snapshot of the repository is not listed", async () => {
		const withRepo = await makeRig({ restic: true });
		const started = await withRepo.backups.run({ name: WIN });
		await finished(withRepo.jobs, started.jobId);
		expect(
			await listUnencrypted({
				...deps(),
				backups: withRepo.backups,
				nasFolder: async () => null,
			}),
		).toEqual([]);
		withRepo.dispose();
	});

	test("a NAS that is not set up lists only the backups", async () => {
		expect(
			await listUnencrypted({ ...deps(), nasFolder: async () => null }),
		).toEqual([]);
	});
});

describe("deleting an unencrypted copy", () => {
	test("a backup folder is removed with its row", async () => {
		const started = await rig.backups.run({ name: WIN, target: TARGET });
		await finished(rig.jobs, started.jobId);
		const out = await deleteUnencrypted(deps(), {
			kind: "vm-backup",
			id: started.backupId,
			confirm: true,
		});
		expect(out).toEqual({ jobId: null });
		expect(rig.backups.list()).toEqual([]);
	});

	test("an export file is removed by a job, and only a listed one", async () => {
		exportFile("haos-vda-20261030-1432.vmdk");
		const out = await deleteUnencrypted(deps(), {
			kind: "export",
			id: "haos-vda-20261030-1432.vmdk",
			confirm: true,
		});
		const view = await finished(rig.jobs, out.jobId as string);
		expect(view.state, view.message).toBe("succeeded");
		expect(await listUnencrypted({ ...deps(), backups: undefined })).toEqual(
			[],
		);
		for (const id of [
			"debian-13.iso",
			"../haos-vda-20261030-1432.vmdk",
			"haos-vda-20261030-1432.vmdk",
		])
			await expect(
				deleteUnencrypted(deps(), { kind: "export", id, confirm: true }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
