import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { finished, makeRig, type Rig } from "../../backups/test-rig.js";

// Checking a streamed backup on the mock host: every part is read back from the (fake) repository and compared with the manifest.

const HAOS = "haos";
const GIB = 2 ** 30;

let rig: Rig;
let id: string;
beforeEach(async () => {
	rig = await makeRig({ restic: true });
	const uuid = (await rig.vm.get(HAOS))?.id ?? "";
	rig.helper.setFirmware(uuid, {
		nvram: Buffer.from("NVRAM-VARS").toString("base64"),
		tpm: [],
	});
	const data = Buffer.concat([
		qcow2Header({ sizeBytes: GIB }),
		randomBytes(3 * 1024 * 1024),
	]);
	const volume = (await rig.vm.get(HAOS))?.disks[0]?.volume as string;
	await rig.vm.writeVolume(
		"neo-vms",
		volume,
		data.length,
		Readable.from([data]),
	);
	const made = await rig.backups.run({ name: HAOS });
	expect((await finished(rig.jobs, made.jobId)).state).toBe("succeeded");
	id = made.backupId;
	expect(rig.backups.store.get(id)?.diskSnapshots).toHaveLength(1);
});
afterEach(() => {
	vi.restoreAllMocks();
	rig.dispose();
});

const verify = async () => {
	const { jobId } = await rig.backups.verify(id);
	return finished(rig.jobs, jobId);
};
const part = () => {
	const found = rig.restic?.repo?.snapshots.find((s) =>
		s.tags.includes("part:disk"),
	);
	if (!found?.files) throw new Error("no part");
	return found;
};

describe("verifying a streamed backup", () => {
	test("reads every part back and marks the backup verified", async () => {
		const upload = vi.spyOn(rig.vm, "writeVolume");
		const view = await verify();
		expect(view.state, view.message ?? "").toBe("succeeded");
		expect(view.result).toMatchObject({ files: 1 });
		expect(rig.backups.store.get(id)?.verifiedAt).not.toBeNull();
		expect(upload).not.toHaveBeenCalled();
	});

	test("a changed part is named and the backup is not marked verified", async () => {
		const one = part();
		const [path, data] = [...(one.files?.entries() ?? [])][0] as [
			string,
			Buffer,
		];
		const changed = Buffer.from(data);
		changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
		one.files?.set(path, changed);
		const view = await verify();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/damaged.*vda\.qcow2/);
		expect(rig.backups.store.get(id)?.verifiedAt).toBeNull();
	});

	test("a part that is gone is named", async () => {
		const gone = part().id;
		const repo = rig.restic?.repo;
		if (repo) repo.snapshots = repo.snapshots.filter((s) => s.id !== gone);
		const view = await verify();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/vda\.qcow2/);
		expect(rig.backups.store.get(id)?.verifiedAt).toBeNull();
	});
});
