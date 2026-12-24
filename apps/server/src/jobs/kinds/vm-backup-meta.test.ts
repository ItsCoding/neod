import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeBackupMeta } from "./vm-backup-meta.js";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-meta-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const UUID = "11111111-2222-3333-4444-555555555555";

/** What the job logs while it writes the definition of a UEFI machine whose variables are in `nvram`. */
const logged = async (
	nvram: string,
	domainXml = `<domain><name>web01</name><uuid>${UUID}</uuid><os firmware='efi'><loader type='pflash'/><nvram>${nvram}</nvram></os><devices/></domain>`,
) => {
	const lines: string[] = [];
	await writeBackupMeta({
		dir,
		manifestBase: {
			v: 1,
			machine: { uuid: UUID, name: "web01" },
			disks: [],
			excluded: [],
			keyFingerprint: null,
		} as never,
		firmware: null,
		key: null,
		backupId: "b1",
		domainXml,
		log: (line) => lines.push(line),
	});
	return lines;
};

describe("a backup of a machine whose UEFI file has another name", () => {
	test("says that the UEFI variables are not in it", async () => {
		const file = "/var/lib/libvirt/qemu/nvram/old-name_VARS.fd";
		expect(await logged(file)).toEqual([
			expect.stringContaining(
				`not in this backup: its UEFI variables are in ${file}`,
			),
		]);
	});

	test("says nothing for the usual file", async () => {
		expect(
			await logged("/var/lib/libvirt/qemu/nvram/web01_VARS.qcow2"),
		).toEqual([]);
	});
});

describe("a definition neod cannot read", () => {
	test("does not fail the backup: the job says that neod could not tell", async () => {
		expect(await logged("", "<other/>")).toEqual([
			expect.stringContaining("neod could not tell"),
		]);
	});
});
