import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import type { MachineDetail } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { moveChecks } from "./move.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";
import { writeMoveSpeed } from "./move-speed.js";

// What is looked at before anything stops: every check passes on its own and is refused on its own, with what to change.

let m: MoveRig;
afterEach(() => m.dispose());

const run = (backup = false) =>
	moveChecks(m.startDeps, { name: MV, to: m.dstBox, backup });
const one = async (id: string, backup = false) => {
	const found = (await run(backup)).checks.find((c) => c.id === id);
	expect(found, `a check named ${id}`).toBeDefined();
	return found as NonNullable<typeof found>;
};
/** The machine as the first box reports it, with something changed (the mock has no setting for every field). */
function report(change: Partial<MachineDetail>): void {
	const real = m.local.get.bind(m.local);
	m.local.get = async (name: string) => {
		const d = await real(name);
		return d ? ({ ...d, ...change } as MachineDetail) : d;
	};
}
const AMD = {
	vendor: "AuthenticAMD",
	model: "EPYC-Milan",
	features: ["avx2", "sse4_2"],
	models: ["EPYC-Milan", "qemu64"],
};

describe("a machine that can be moved", () => {
	test("every check passes, and the bytes and the estimate are told", async () => {
		m = await moveRig();
		const out = await run();
		expect(out.checks.map((c) => c.id)).toEqual([
			"boxes",
			"state",
			"snapshots",
			"disks",
			"network",
			"cpu",
			"firmware",
			"space",
			"memory",
			"names",
		]);
		expect(out.checks.filter((c) => !c.ok)).toEqual([]);
		expect(out.copyBytes).toBeGreaterThan(0);
		// no speed has been measured between these two boxes: no estimate is made up
		expect(out.bytesPerSecond).toBeNull();
		expect(out.estimateSeconds).toBeNull();
	});

	test("a measured speed makes an estimate, with the way back and the read-back counted", async () => {
		m = await moveRig();
		writeMoveSpeed(m.rig.db, "local", m.dstBox, 1_000_000, Date.now());
		const out = await run();
		expect(out.bytesPerSecond).toBe(1_000_000);
		expect(out.estimateSeconds).toBe(
			Math.ceil((out.copyBytes * 2) / 1_000_000),
		);
	});

	test("a running machine is fine: it is shut down the normal way", async () => {
		m = await moveRig({ running: true });
		expect((await one("state")).ok).toBe(true);
	});

	test("a machine that does not exist, and a move to the box it is on, are refused", async () => {
		m = await moveRig();
		await expect(
			moveChecks(m.startDeps, { name: "nothing", to: m.dstBox }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			moveChecks(m.startDeps, { name: MV, to: m.srcBox }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("the boxes", () => {
	test("a box that is away refuses, and says nothing else", async () => {
		m = await moveRig();
		const box = m.startDeps.box;
		m.startDeps.box = (id) => {
			const b = box(id);
			return b && id !== "local" ? { ...b, online: false } : b;
		};
		const out = await run();
		expect(out.checks).toHaveLength(1);
		expect(out.checks[0]).toMatchObject({ id: "boxes", ok: false });
		expect(out.checks[0]?.fix).toBeTruthy();
	});

	test("two releases refuse: the two panels must speak the same way", async () => {
		m = await moveRig();
		const box = m.startDeps.box;
		m.startDeps.box = (id) => {
			const b = box(id);
			return b && id !== "local" ? { ...b, release: "0.9.0" } : b;
		};
		expect(await one("boxes")).toMatchObject({ ok: false });
	});
});

describe("the state", () => {
	test("a machine that is paused is refused with what to do", async () => {
		m = await moveRig();
		report({ state: "paused" });
		expect(await one("state")).toMatchObject({ ok: false });
	});

	test("a machine with snapshots is refused: they belong to the disks of this box", async () => {
		m = await moveRig();
		report({ snapshotCount: 2 });
		expect(await one("snapshots")).toMatchObject({ ok: false });
	});

	test("a machine of a job that is busy with it is refused", async () => {
		m = await moveRig();
		m.startDeps.jobOn = () => "backup.vm";
		const out = await run();
		expect(out.checks.some((c) => !c.ok)).toBe(true);
	});
});

describe("the disks", () => {
	test("a disk outside the machine storage is refused", async () => {
		m = await moveRig();
		report({
			disks: (await m.local.get(MV))?.disks.map((d) => ({
				...d,
				pool: null,
				volume: null,
			})) as MachineDetail["disks"],
		});
		expect(await one("disks")).toMatchObject({ ok: false });
	});

	test("a disk that leans on a base image is refused: the copy of the one file would not start", async () => {
		m = await moveRig();
		await m.local.writeVolume(
			"neo-vms",
			`${MV}-disk0.qcow2`,
			65536,
			Readable.from(
				qcow2Header({ backing: "base.qcow2", sizeBytes: 64 * 2 ** 20 }),
			),
		);
		const check = await one("disks");
		expect(check.ok).toBe(false);
		expect(check.text).toMatch(/base image/);
	});

	test("neod's own backup layer is named as that: neod merges it, and no hand command is asked for", async () => {
		m = await moveRig({ running: true });
		const disk = (await m.local.get(MV))?.disks.find((d) => d.volume);
		const made = await m.local.beginBackupSnapshot(MV, "abc123def456", [
			disk?.target as string,
		]);
		// like the real layer: a file that leans on the disk
		await m.local.writeVolume(
			"neo-vms",
			made.disks[0]?.overlay as string,
			65536,
			Readable.from(
				qcow2Header({ backing: `${MV}-disk0.qcow2`, sizeBytes: 64 * 2 ** 20 }),
			),
		);
		const check = await one("disks");
		expect(check).toMatchObject({
			ok: false,
			text: "A backup's working layer is still in place; neod merges it",
			fix: "Try again in a few minutes",
		});
	});
});

describe("the processor", () => {
	test("host-passthrough from another vendor is refused", async () => {
		m = await moveRig({
			hostOne: { cpu: AMD },
			hostTwo: { cpu: { ...AMD, vendor: "GenuineIntel", model: "Skylake" } },
		});
		report({ cpuModel: "host-passthrough" });
		const check = await one("cpu");
		expect(check.ok).toBe(false);
		expect(check.fix).toMatch(/named model/);
	});

	test("host-passthrough with a feature the target lacks is a warning that names it, not a refusal", async () => {
		m = await moveRig({
			hostOne: { cpu: { ...AMD, features: ["avx2", "avx512f"] } },
			hostTwo: { cpu: { ...AMD, features: ["avx2"] } },
		});
		report({ cpuModel: "host-passthrough" });
		const check = await one("cpu");
		expect(check).toMatchObject({ ok: true, warning: true });
		expect(check.text).toMatch(/avx512f/);
	});

	test("host-passthrough from the same vendor, with the same features, is plain ok", async () => {
		m = await moveRig({ hostOne: { cpu: AMD }, hostTwo: { cpu: AMD } });
		report({ cpuModel: "host-passthrough" });
		expect(await one("cpu")).toMatchObject({ ok: true, warning: false });
	});

	test("a fixed model that the target lacks is refused; one it has is ok", async () => {
		m = await moveRig({ hostOne: { cpu: AMD }, hostTwo: { cpu: AMD } });
		report({ cpuModel: "Skylake-Client" });
		expect(await one("cpu")).toMatchObject({ ok: false });
		await m.dispose();
		m = await moveRig({ hostOne: { cpu: AMD }, hostTwo: { cpu: AMD } });
		report({ cpuModel: "EPYC-Milan" });
		expect(await one("cpu")).toMatchObject({ ok: true });
	});
});

describe("the network", () => {
	test("the bridge of the machine must be on the target", async () => {
		m = await moveRig({ hostTwo: { bridges: ["br1"] } });
		expect(await one("network")).toMatchObject({ ok: false });
	});

	test("another default gateway on the target is refused: the machine would not find its way", async () => {
		m = await moveRig({
			hostTwo: {
				gateway: { address: "192.168.2.1", mac: "02:00:00:00:00:09" },
			},
		});
		const check = await one("network");
		expect(check.ok).toBe(false);
		expect(check.text).toMatch(/gateway/i);
	});

	test("a gateway whose hardware address is not known on one box is only a remark", async () => {
		m = await moveRig({
			hostTwo: { gateway: { address: "192.168.1.1", mac: null } },
		});
		expect((await one("network")).ok).toBe(true);
	});

	test("a machine on the NAT network is refused", async () => {
		m = await moveRig();
		report({
			nics: (await m.local.get(MV))?.nics.map((n) => ({
				...n,
				source: { kind: "nat" as const },
			})) as MachineDetail["nics"],
		});
		expect(await one("network")).toMatchObject({ ok: false });
	});
});

describe("the firmware", () => {
	test("UEFI that the target does not have is refused", async () => {
		m = await moveRig({ hostTwo: { uefi: false } });
		report({ firmware: "uefi" });
		expect(await one("firmware")).toMatchObject({ ok: false });
	});

	test("a TPM that the target cannot give is refused", async () => {
		m = await moveRig({ hostTwo: { tpm: false } });
		report({ firmware: "uefi", tpm: true });
		expect(await one("firmware")).toMatchObject({ ok: false });
	});

	test("a BIOS machine needs neither", async () => {
		m = await moveRig({ hostTwo: { uefi: false, tpm: false } });
		report({ firmware: "bios", tpm: false });
		expect(await one("firmware")).toMatchObject({ ok: true });
	});
});

describe("room, memory, names", () => {
	test("a target pool without room for the disks and the 10 GB kept free is refused", async () => {
		m = await moveRig({ poolBytesTwo: 5 * 2 ** 30 });
		const check = await one("space");
		expect(check.ok).toBe(false);
		expect(check.fix).toMatch(/Free/);
	});

	test("memory that is promised to other machines on the target is refused", async () => {
		m = await moveRig();
		report({ maxMemoryMiB: 10_000_000 });
		expect(await one("memory")).toMatchObject({ ok: false });
	});

	test("a name, a disk file, a UUID or a kept original on the target is refused", async () => {
		m = await moveRig();
		await m.dst.createVolume("neo-vms", `${MV}-disk0.qcow2`, 1024, "raw");
		const check = await one("names");
		expect(check.ok).toBe(false);
		expect(check.text).toMatch(/disk file/);
	});

	test("a box that cannot say which machines it has is a refusal: an error is never read as free", async () => {
		m = await moveRig();
		m.box.driver.get = async () => {
			throw new Error("the box did not answer");
		};
		const check = await one("names");
		expect(check.ok).toBe(false);
		expect(check.text).toMatch(/could not say which machines/);
		expect(check.fix).toMatch(/Try again/);
	});

	test("the kept original of an earlier move holds the name", async () => {
		m = await moveRig();
		m.rig.machines.originals.begin({
			uuid: "00000000-0000-4000-8000-000000000001",
			name: MV,
			fromBox: m.dstBox,
			toBox: m.srcBox,
			xml: "<domain/>",
			volumes: [],
			bytes: 0,
			jobId: null,
			startAfter: false,
			autostart: false,
		});
		expect(await one("names")).toMatchObject({ ok: false });
	});
});

describe("the backup", () => {
	test("a backup that cannot be made refuses the move before anything stops", async () => {
		m = await moveRig();
		m.startDeps.backupBlocked = async () => "the destination is not reachable";
		const check = await one("backup", true);
		expect(check.ok).toBe(false);
		expect(check.text).toMatch(/not reachable/);
	});

	test("without a backup there is no backup check", async () => {
		m = await moveRig();
		m.startDeps.backupBlocked = async () => "the destination is not reachable";
		expect((await run(false)).checks.some((c) => c.id === "backup")).toBe(
			false,
		);
	});
});
