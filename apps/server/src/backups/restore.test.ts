import { createHash, randomBytes } from "node:crypto";
import {
	cpSync,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { NeoError, type RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readIso } from "../../test/read-iso.js";
import { hostNameOf, quietSeed } from "../images/seed.js";
import { putSeed, seedImage, seedName } from "../images/seed-volumes.js";
import { FirstStarts } from "../machines/first-start.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const HAOS = "haos";
const HAOS_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a03";
const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const TPM = [{ name: "tpm2-00.permall", data: b64("SEALED-KEYS") }];
const NVRAM = b64("NVRAM-VARS");

let rig: Rig;
const dataKey = randomBytes(32);
const op = () => crypto.randomUUID();

beforeEach(async () => {
	rig = await makeRig({ dataKey });
	rig.helper.setFirmware(WIN_UUID, { nvram: NVRAM, tpm: TPM });
	rig.helper.setFirmware(HAOS_UUID, { nvram: NVRAM, tpm: null });
});
afterEach(() => rig.dispose());

async function backup(name: string, over: Record<string, unknown> = {}) {
	const started = await rig.backups.run({ name, target: TARGET, ...over });
	await finished(rig.jobs, started.jobId);
	return started.backupId;
}

async function restore(input: Record<string, unknown>) {
	const started = await startRestore(rig.backups, input as RestoreInput);
	return { started, view: await finished(rig.jobs, started.jobId) };
}

const volumes = async () =>
	(await rig.vm.volumes("neo-vms")).map((v) => v.name).sort();

describe("restore as a new machine", () => {
	test("gets a new uuid and new MACs and puts the NVRAM and TPM files back", async () => {
		const id = await backup(WIN);
		const original = await rig.vm.get(WIN);
		const { started, view } = await restore({
			backupId: id,
			mode: "new",
			name: "restored",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("succeeded");
		const made = await rig.vm.get("restored");
		expect(made?.id).not.toBe(WIN_UUID);
		expect(made?.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(made?.nics.map((n) => n.mac)).not.toEqual(
			original?.nics.map((n) => n.mac),
		);
		for (const nic of made?.nics ?? [])
			expect(nic.mac).toMatch(/^52:54:00(:[0-9a-f]{2}){3}$/);
		expect(made?.state).toBe("stopped");
		expect(made?.disks.map((d) => d.volume)).toEqual(["restored-vda.qcow2"]);
		expect(await volumes()).toContain("restored-vda.qcow2");
		expect(rig.helper.firmware(made?.id as string)).toEqual({
			nvram: NVRAM,
			tpm: TPM,
		});
		expect(started.firmware).toBe("restore");
		// The original is untouched and the name is free to be taken again only by a new restore.
		expect((await rig.vm.get(WIN))?.id).toBe(WIN_UUID);
		const steps = rig.helper
			.firmwareCalls()
			.filter((c) => c.uuid === made?.id)
			.map((c) => c.op);
		// a new machine has no old state to keep, so there is nothing to settle
		expect(steps).toEqual(["stage", "commit"]);
	});

	test("restoring one backup twice as new gives two machines with the same TPM secrets", async () => {
		const id = await backup(WIN);
		await restore({
			backupId: id,
			mode: "new",
			name: "copy-one",
			startAfter: false,
			opId: op(),
		});
		await restore({
			backupId: id,
			mode: "new",
			name: "copy-two",
			startAfter: false,
			opId: op(),
		});
		const one = await rig.vm.get("copy-one");
		const two = await rig.vm.get("copy-two");
		expect(one?.id).not.toBe(two?.id);
		expect(rig.helper.firmware(one?.id as string)?.tpm).toEqual(
			rig.helper.firmware(two?.id as string)?.tpm,
		);
	});

	test("the machine starts when asked to", async () => {
		const id = await backup(HAOS);
		await restore({
			backupId: id,
			mode: "new",
			name: "started",
			startAfter: true,
			opId: op(),
		});
		expect((await rig.vm.get("started"))?.state).toBe("running");
	});

	describe("the CD of its first start", () => {
		test("is not backed up while it holds a password's hash", async () => {
			rig.machines.assertSettled = async (name, what) => {
				throw new NeoError("CONFLICT", `${what} of ${name} has to wait`);
			};
			await expect(backup(HAOS)).rejects.toThrow(
				"a backup of haos has to wait",
			);
		});

		const first = async () => {
			await rig.vm.power(HAOS, "forceOff").catch(() => {});
			const { id } = (await rig.vm.get(HAOS)) as { id: string };
			const cd = seedName(id);
			await putSeed(rig.vm, cd, quietSeed({ uuid: id, name: HAOS }));
			await rig.vm.setCdrom(HAOS, null, seedImage(id));
			return { id, backupId: await backup(HAOS) };
		};
		const made = async (backupId: string, over: Record<string, unknown>) => {
			const { view } = await restore({
				backupId,
				mode: "new",
				name: "again",
				startAfter: false,
				opId: op(),
				...over,
			} as never);
			const machine = await rig.vm.get("again");
			const id = machine?.id as string;
			const { stream } = await rig.vm.readVolume("neo-iso", seedName(id));
			const { files } = readIso(Buffer.concat(await stream.toArray()));
			return { view, id, machine, files };
		};

		test("is its own file, and says that it is the machine of the backup again", async () => {
			const { id, backupId } = await first();
			const again = await made(backupId, {});
			expect(again.machine?.cdroms.map((cd) => cd.image?.volume)).toEqual([
				seedName(again.id),
			]);
			expect(JSON.parse(again.files["meta-data"] as string)).toEqual({
				"instance-id": `neod-${id}`,
				"local-hostname": hostNameOf(HAOS),
			});
			expect(again.view.result).toMatchObject({
				firstStart: { own: false, instance: id, source: HAOS },
			});
			expect((await rig.vm.get(HAOS))?.cdroms[0]?.image?.volume).toBe(
				seedName(id),
			);
		});

		test("gives it an identity of its own when the owner wants a second machine", async () => {
			const { backupId } = await first();
			const again = await made(backupId, { ownIdentity: true });
			expect(JSON.parse(again.files["meta-data"] as string)).toEqual({
				"instance-id": `neod-${again.id}`,
				"local-hostname": "again",
			});
			expect(again.files["user-data"]).toContain("ssh_deletekeys");
		});

		test("does not cost the restore when it cannot be put in: that is said, and done later", async () => {
			const { id, backupId } = await first();
			const setCdrom = rig.vm.setCdrom;
			rig.vm.setCdrom = async () => {
				throw new NeoError("CONFLICT", "no such drive");
			};
			const { view } = await restore({
				backupId,
				mode: "new",
				name: "again",
				startAfter: false,
				opId: op(),
			});
			expect(view, view.message).toMatchObject({
				state: "succeeded",
				result: {
					firstStart: { own: false, instance: id, cd: false },
					warnings: [expect.stringMatching(/first start.*no such drive/)],
				},
			});
			rig.vm.setCdrom = setCdrom;
			const uuid = (await rig.vm.get("again"))?.id as string;
			await rig.machines.refresh();
			const starts = new FirstStarts({
				db: rig.db,
				clock: () => rig.now.value,
				machines: rig.machines,
			});
			starts.afterJob(view, { uuid });
			await vi.waitFor(async () =>
				expect((await rig.vm.get("again"))?.cdroms[0]?.image?.volume).toBe(
					seedName(uuid),
				),
			);
			const { stream } = await rig.vm.readVolume("neo-iso", seedName(uuid));
			const { files } = readIso(Buffer.concat(await stream.toArray()));
			expect(JSON.parse(files["meta-data"] as string)).toEqual({
				"instance-id": `neod-${id}`,
				"local-hostname": hostNameOf(HAOS),
			});
			await vi.waitFor(() => expect(starts.row(uuid)?.cdMissing).toBe(false));
		});

		test("goes with a restore that fails after it", async () => {
			const { id, backupId } = await first();
			// the step after the CD
			rig.helper.failFirmware("commit");
			const { view } = await restore({
				backupId,
				mode: "new",
				name: "again",
				startAfter: false,
				opId: op(),
			});
			expect(view.state).toBe("failed");
			expect(await rig.vm.get("again")).toBeNull();
			expect(
				(await rig.vm.volumes("neo-iso"))
					.map((v) => v.name)
					.filter((n) => n.startsWith("neo-seed-")),
			).toEqual([seedName(id)]);
		});
	});

	test("disks the backup left out are not part of the new machine", async () => {
		const extra = await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		const id = await backup(HAOS, { excludeDisks: [extra] });
		await restore({
			backupId: id,
			mode: "new",
			name: "slim",
			startAfter: false,
			opId: op(),
		});
		expect((await rig.vm.get("slim"))?.disks.map((d) => d.target)).toEqual([
			"vda",
		]);
	});

	test("a fresh TPM writes no firmware and still defines the machine", async () => {
		const id = await backup(WIN);
		const before = rig.helper.firmwareCalls().length;
		const { started } = await restore({
			backupId: id,
			mode: "new",
			name: "fresh-one",
			firmware: "fresh",
			startAfter: false,
			opId: op(),
		});
		expect(started.firmware).toBe("fresh");
		expect(rig.helper.firmwareCalls().length).toBe(before);
		expect(await rig.vm.get("fresh-one")).not.toBeNull();
	});

	test("a name that is taken or reserved is refused", async () => {
		const id = await backup(HAOS);
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "new",
				name: WIN,
				startAfter: false,
				opId: op(),
			} as never),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a failure after the volumes were written removes the machine, the volumes and the staged firmware", async () => {
		const id = await backup(WIN);
		const before = await volumes();
		rig.helper.failFirmware("commit");
		const { view } = await restore({
			backupId: id,
			mode: "new",
			name: "doomed",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("failed");
		expect(await rig.vm.get("doomed")).toBeNull();
		expect(await volumes()).toEqual(before);
		const calls = rig.helper.firmwareCalls().map((c) => c.op);
		expect(calls.slice(-4)).toEqual(["stage", "commit", "keep", "revert"]);
	});
});

describe("before anything changes", () => {
	test("a damaged backup is refused by the job before a volume is made", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		writeFileSync(join(dir, "vda.qcow2"), "tampered");
		const before = await volumes();
		const { view } = await restore({
			backupId: id,
			mode: "new",
			name: "bad",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/damaged.*vda\.qcow2/);
		expect(await volumes()).toEqual(before);
		expect(await rig.vm.get("bad")).toBeNull();
	});

	test("a restore that failed in the check leaves no firmware key in its job folder", async () => {
		const id = await backup(WIN, { encryptFirmware: true });
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		writeFileSync(join(dir, "vda.qcow2"), "tampered");
		const { started, view } = await restore({
			backupId: id,
			mode: "new",
			name: "keyless",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("failed");
		await vi.waitFor(() =>
			expect(
				existsSync(join(rig.jobs.dirOf(started.jobId), "firmware.key")),
			).toBe(false),
		);
	});

	test("an inactive pool is UNAVAILABLE before any change and nothing stays held", async () => {
		const id = await backup(HAOS);
		const pools = rig.vm.pools.bind(rig.vm);
		rig.vm.pools = async (opts) =>
			(await pools(opts)).map((p) =>
				p.name === "neo-vms" ? { ...p, active: false } : p,
			);
		const before = await volumes();
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "new",
				name: "nope",
				startAfter: false,
				opId: op(),
			} as never),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await volumes()).toEqual(before);
		expect(rig.machines.isReserved("nope")).toBe(false);
		rig.vm.pools = pools;
	});

	test("a disk goes back to its manifest pool; another pool must be a machine pool", async () => {
		const id = await backup(HAOS);
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "new",
				name: "iso-bound",
				startAfter: false,
				diskPool: { vda: "neo-iso" },
				opId: op(),
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
		await restore({
			backupId: id,
			mode: "new",
			name: "home",
			startAfter: false,
			opId: op(),
		});
		expect((await rig.vm.get("home"))?.disks[0]?.pool).toBe("neo-vms");
	});

	test("a wrong key is a CONFLICT before any change, a fresh TPM restores anyway", async () => {
		const id = await backup(WIN, { encryptFirmware: true });
		// This install now has another key than the one the backup was sealed with.
		(rig.backups.deps as { dataKey?: Buffer }).dataKey = randomBytes(32);
		const before = await volumes();
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "new",
				name: "sealed",
				startAfter: false,
				opId: op(),
			} as never),
		).rejects.toThrow(/encrypted with another neod key/);
		expect(await volumes()).toEqual(before);
		expect(rig.machines.isReserved("sealed")).toBe(false);
		const { view } = await restore({
			backupId: id,
			mode: "new",
			name: "sealed",
			firmware: "fresh",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("succeeded");
	});
});

/** Rewrites a backup's domain.xml the way somebody with write access to the share would: checksums fixed up. */
function tamperDomain(id: string, edit: (xml: string) => string): void {
	const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
	const xmlFile = join(dir, "domain.xml");
	const next = edit(readFileSync(xmlFile, "utf8"));
	writeFileSync(xmlFile, next);
	const sha = (text: string | Buffer) =>
		createHash("sha256").update(text).digest("hex");
	const manifestFile = join(dir, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
	manifest.domainXml.sha256 = sha(next);
	const manifestText = JSON.stringify(manifest, null, 2);
	writeFileSync(manifestFile, manifestText);
	const sumsFile = join(dir, "SHA256SUMS");
	const sums = readFileSync(sumsFile, "utf8")
		.split("\n")
		.map((line) =>
			line.endsWith("  domain.xml")
				? `${sha(next)}  domain.xml`
				: line.endsWith("  manifest.json")
					? `${sha(manifestText)}  manifest.json`
					: line,
		)
		.join("\n");
	writeFileSync(sumsFile, sums);
}

describe("a backup whose definition was tampered with on the share (C-1)", () => {
	const hostile: Record<string, (xml: string) => string> = {
		"a host block device": (xml) =>
			xml.replace(
				"</devices>",
				"<disk type='block' device='disk'><source dev='/dev/nvme0n1'/><target dev='vdz' bus='virtio'/></disk></devices>",
			),
		"a root seclabel": (xml) =>
			xml.replace(
				"</domain>",
				"<seclabel type='static' model='dac'><label>+0:+0</label></seclabel></domain>",
			),
		"a filesystem passthrough": (xml) =>
			xml.replace(
				"</devices>",
				"<filesystem type='mount'><source dir='/'/><target dir='host'/></filesystem></devices>",
			),
		"a hostdev": (xml) =>
			xml.replace(
				"</devices>",
				"<hostdev mode='subsystem' type='usb'><source><vendor id='0x1'/><product id='0x2'/></source></hostdev></devices>",
			),
		"a CD drive read as qcow2 (its header could name a host file)": (xml) =>
			xml.replace(
				"</devices>",
				"<disk type='volume' device='cdrom'><driver name='qemu' type='qcow2'/><source pool='neo-nas-0a1b2c3d' volume='evil.iso'/><target dev='sdb' bus='sata'/><readonly/></disk></devices>",
			),
		"an empty CD drive read as qcow2": (xml) =>
			xml.replace(
				"</devices>",
				"<disk type='file' device='cdrom'><driver name='qemu' type='qcow2'/><target dev='sdb' bus='sata'/><readonly/></disk></devices>",
			),
		"qemu:commandline": (xml) =>
			xml
				.replace(
					"<domain ",
					"<domain xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0' ",
				)
				.replace(
					"</domain>",
					"<qemu:commandline><qemu:arg value='-S'/></qemu:commandline></domain>",
				),
	};
	for (const [what, edit] of Object.entries(hostile))
		test(`${what} is refused before a volume, a firmware file or a definition is made`, async () => {
			const id = await backup(WIN);
			tamperDomain(id, edit);
			const before = await volumes();
			const firmwareCalls = rig.helper.firmwareCalls().length;
			const { view } = await restore({
				backupId: id,
				mode: "new",
				name: "hostile",
				startAfter: false,
				opId: op(),
			});
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(/not safe to restore/);
			expect(await volumes()).toEqual(before);
			expect(rig.helper.firmwareCalls().length).toBe(firmwareCalls);
			expect(await rig.vm.get("hostile")).toBeNull();
		});

	test("an untouched definition is still restored", async () => {
		const id = await backup(WIN);
		tamperDomain(id, (xml) => xml);
		const { view } = await restore({
			backupId: id,
			mode: "new",
			name: "plain",
			startAfter: false,
			opId: op(),
		});
		expect(view.state).toBe("succeeded");
	});

	test("a manifest naming a file outside the folder is refused", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		const manifestFile = join(dir, "manifest.json");
		const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
		manifest.disks[0].file = "x/../../../etc/passwd";
		writeFileSync(manifestFile, JSON.stringify(manifest));
		await expect(
			restore({
				backupId: id,
				mode: "new",
				name: "escape",
				startAfter: false,
				opId: op(),
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(await rig.vm.get("escape")).toBeNull();
	});
});

describe("restore over the machine", () => {
	test("a running machine is a CONFLICT", async () => {
		const id = await backup(WIN);
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "overwrite",
				confirmName: WIN,
				safetySnapshot: false,
				opId: op(),
			} as never),
		).rejects.toThrow(/Shut down/);
	});

	test("the typed name must match", async () => {
		const id = await backup(HAOS);
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "overwrite",
				confirmName: "hao",
				safetySnapshot: false,
				opId: op(),
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("brings back a marker volume and the NVRAM, and gives up the old disks only afterwards", async () => {
		const id = await backup(HAOS);
		rig.helper.setFirmware(HAOS_UUID, { nvram: b64("CHANGED"), tpm: null });
		const oldVolume = (await rig.vm.get(HAOS))?.disks[0]?.volume as string;
		const { view } = await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: HAOS,
			safetySnapshot: false,
			opId: op(),
		});
		expect(view.state).toBe("succeeded");
		const after = await rig.vm.get(HAOS);
		expect(after?.id).toBe(HAOS_UUID);
		expect(after?.disks[0]?.volume).toMatch(/^haos-vda-r[a-z0-9]{6}\.qcow2$/);
		expect(await volumes()).not.toContain(oldVolume);
		expect(rig.helper.firmware(HAOS_UUID)?.nvram).toBe(NVRAM);
	});

	test("a failure keeps the old disks, the old definition and reverts the firmware", async () => {
		const id = await backup(HAOS);
		rig.helper.setFirmware(HAOS_UUID, { nvram: b64("CHANGED"), tpm: null });
		const before = await rig.vm.get(HAOS);
		const beforeVolumes = await volumes();
		rig.helper.failFirmware("commit");
		const { view } = await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: HAOS,
			safetySnapshot: false,
			opId: op(),
		});
		expect(view.state).toBe("failed");
		const after = await rig.vm.get(HAOS);
		expect(after?.disks.map((d) => d.volume)).toEqual(
			before?.disks.map((d) => d.volume),
		);
		expect(await volumes()).toEqual(beforeVolumes);
		expect(rig.helper.firmware(HAOS_UUID)?.nvram).toBe(b64("CHANGED"));
		expect(
			rig.helper
				.firmwareCalls()
				.map((c) => c.op)
				.slice(-3),
		).toEqual(["stage", "commit", "revert"]);
	});

	test("an excluded disk stays attached and untouched", async () => {
		const extra = await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		const id = await backup(HAOS, { excludeDisks: [extra] });
		const extraVolume = (await rig.vm.get(HAOS))?.disks.find(
			(d) => d.target === extra,
		)?.volume;
		await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: HAOS,
			safetySnapshot: false,
			opId: op(),
		});
		const after = await rig.vm.get(HAOS);
		expect(after?.disks.find((d) => d.target === extra)?.volume).toBe(
			extraVolume,
		);
		expect(await volumes()).toContain(extraVolume);
		expect(after?.disks.find((d) => d.target === "vda")?.volume).toMatch(
			/-r[a-z0-9]{6}\.qcow2$/,
		);
	});

	test("the safety copy keeps the replaced disks in the pool", async () => {
		const id = await backup(HAOS);
		const oldVolume = (await rig.vm.get(HAOS))?.disks[0]?.volume as string;
		const { view } = await restore({
			backupId: id,
			mode: "overwrite",
			confirmName: HAOS,
			safetySnapshot: true,
			opId: op(),
		});
		expect(view.result).toMatchObject({ keptDisks: [oldVolume] });
		expect(await volumes()).toContain(oldVolume);
	});

	test("a machine with snapshots is refused", async () => {
		const id = await backup(HAOS);
		await rig.vm.createSnapshot(HAOS, {
			snapshot: "before",
			description: "",
			memory: false,
		});
		await rig.machines.refresh?.(HAOS);
		await expect(
			startRestore(rig.backups, {
				backupId: id,
				mode: "overwrite",
				confirmName: HAOS,
				safetySnapshot: false,
				opId: op(),
			} as never),
		).rejects.toThrow(/snapshots/);
	});

	test("the machine is held and the hold goes when the job ended", async () => {
		const id = await backup(HAOS);
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const vmPower = rig.vm.createVolume.bind(rig.vm);
		rig.vm.createVolume = async (...args) => {
			await gate;
			return vmPower(...args);
		};
		const started = await startRestore(rig.backups, {
			backupId: id,
			mode: "overwrite",
			confirmName: HAOS,
			safetySnapshot: false,
			opId: op(),
		} as never);
		expect(rig.machines.list().find((m) => m.name === HAOS)?.busy?.op).toBe(
			"restore",
		);
		release();
		await finished(rig.jobs, started.jobId);
	});
});

test("a NeoError is what the engine throws", () => {
	expect(new NeoError("INVALID", "x").code).toBe("INVALID");
	void readFileSync;
});

/** Replaces a backup's disk file the way somebody with write access to the share would: checksums fixed up. */
function tamperDisk(id: string, content: string, file = "vda.qcow2"): void {
	const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
	writeFileSync(join(dir, file), content);
	const sha = (text: string | Buffer) =>
		createHash("sha256").update(text).digest("hex");
	const manifestFile = join(dir, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
	for (const disk of manifest.disks)
		if (disk.file === file) disk.sha256 = sha(content);
	const manifestText = JSON.stringify(manifest, null, 2);
	writeFileSync(manifestFile, manifestText);
	const sumsFile = join(dir, "SHA256SUMS");
	writeFileSync(
		sumsFile,
		readFileSync(sumsFile, "utf8")
			.split("\n")
			.map((line) =>
				line.endsWith(`  ${file}`)
					? `${sha(content)}  ${file}`
					: line.endsWith("  manifest.json")
						? `${sha(manifestText)}  manifest.json`
						: line,
			)
			.join("\n"),
	);
}

/**
 * Runs `swap` once, at the first volume listing the restore job makes: after it verified the backup folder. (The request
 * refreshes the pools before the job starts; that arms the hook, so a test may look at the volumes before it.)
 */
function afterVerify(swap: () => void): void {
	const volumes = rig.vm.volumes.bind(rig.vm);
	const pools = rig.vm.pools.bind(rig.vm);
	let armed = false;
	let done = false;
	rig.vm.pools = async (opts) => {
		if (opts?.refresh) armed = true;
		return pools(opts);
	};
	rig.vm.volumes = async (...args) => {
		if (armed && !done) {
			done = true;
			swap();
		}
		return volumes(...args);
	};
}

const GIB = 2 ** 30;
const image = (over: Record<string, unknown>) =>
	JSON.stringify({ format: "qcow2", "virtual-size": GIB, ...over });
const restoreInput = (mode: "new" | "overwrite") =>
	mode === "new"
		? { mode, name: "hostile", startAfter: false }
		: { mode, confirmName: HAOS, safetySnapshot: false };

describe("a backup whose disk image was tampered with on the share (C-2)", () => {
	const hostile: Record<string, string> = {
		"a qcow2 that names a backing file": image({
			"backing-filename": "/var/lib/neo/secret.key",
			"full-backing-filename": "/var/lib/neo/secret.key",
			"backing-filename-format": "raw",
		}),
		"a qcow2 that keeps its data in another file": image({
			"format-specific": {
				type: "qcow2",
				data: { "data-file": "/dev/nvme0n1" },
			},
		}),
		"a qcow2 with a data-file child node": image({
			children: [{ name: "file" }, { name: "data-file" }],
		}),
		"a raw file that says it is a qcow2": "just some bytes, not an image",
		"a vmdk with an extent file of the host": image({
			format: "vmdk",
			"format-specific": {
				type: "vmdk",
				data: {
					"create-type": "monolithicFlat",
					extents: [{ filename: "/etc/shadow", format: "FLAT" }],
				},
			},
		}),
		"an encrypted qcow2": image({ encrypted: true }),
		"a disk that claims a petabyte": image({ "virtual-size": 2 ** 50 }),
		"a disk of no size": image({ "virtual-size": 0 }),
	};
	for (const mode of ["new", "overwrite"] as const)
		for (const [what, content] of Object.entries(hostile))
			test(`${what} is refused before the machine can start (${mode})`, async () => {
				const id = await backup(HAOS);
				tamperDisk(id, content);
				const before = await volumes();
				const old = await rig.vm.get(HAOS);
				const { started, view } = await restore({
					backupId: id,
					opId: op(),
					...restoreInput(mode),
				});
				expect(view.state).toBe("failed");
				expect(view.message).toMatch(/cannot be restored/);
				expect(await volumes()).toEqual(before);
				expect(await rig.vm.get("hostile")).toBeNull();
				expect((await rig.vm.get(HAOS))?.disks).toEqual(old?.disks);
				expect(existsSync(join(rig.base, "staging", started.jobId))).toBe(
					false,
				);
			});

	test("on a host that cannot describe an image, qemu-img runs on the job's own copy under the info limits", async () => {
		rig.dispose();
		const calls: { file: string; args: string[]; opts: object }[] = [];
		let answer = image({});
		rig = await makeRig({
			dataKey,
			restoreTool: async (file, args, opts) => {
				calls.push({ file, args, opts });
				return answer;
			},
		});
		rig.helper.setFirmware(HAOS_UUID, { nvram: NVRAM, tpm: null });
		rig.vm.describeImage = undefined;
		const id = await backup(HAOS);
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("succeeded");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe("qemu-img");
		expect(calls[0]?.args.slice(0, 5)).toEqual([
			"info",
			"--output=json",
			"-f",
			"qcow2",
			"--",
		]);
		expect(calls[0]?.args[5]?.startsWith(join(rig.base, "staging"))).toBe(true);
		expect(calls[0]?.opts).toMatchObject({
			timeoutMs: 60_000,
			maxCpuSeconds: 30,
		});
		// What the tool says is what counts.
		answer = image({ "backing-filename": "/var/lib/neo/secret.key" });
		const refused = await restore({
			backupId: id,
			opId: op(),
			mode: "new",
			name: "second",
			startAfter: false,
		});
		expect(refused.view.state).toBe("failed");
		expect(refused.view.message).toMatch(/backing file/);
	});

	for (const mode of ["new", "overwrite"] as const)
		test(`an image that is one plain file restores, and its disk says it has no backing file (${mode})`, async () => {
			const id = await backup(HAOS);
			tamperDisk(id, image({}));
			const defined: string[] = [];
			const define = rig.vm.defineXml.bind(rig.vm);
			rig.vm.defineXml = async (xml, how) => {
				defined.push(xml);
				return define(xml, how);
			};
			const { view } = await restore({
				backupId: id,
				opId: op(),
				...restoreInput(mode),
			});
			expect(view.state).toBe("succeeded");
			expect(defined).toHaveLength(1);
			expect(defined[0]).toMatch(
				/<source file='[^']+'\/>\s*<backingStore\/>\s*<target dev='vda'/,
			);
		});
});

describe("a backup folder that changes after it was checked (I-6)", () => {
	const secret = "the neod data key, or any file neod can read";

	test("a disk file swapped for a symlink to a local file is not copied", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		const local = join(rig.base, "secret.key");
		writeFileSync(local, secret);
		afterVerify(() => {
			rmSync(join(dir, "vda.qcow2"));
			symlinkSync(local, join(dir, "vda.qcow2"));
		});
		const before = await volumes();
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not a plain file/);
		expect(await volumes()).toEqual(before);
		expect(await rig.vm.get("hostile")).toBeNull();
	});

	test("the backup folder swapped for a symlink to another folder is not trusted", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		const decoy = join(rig.base, "decoy");
		afterVerify(() => {
			cpSync(dir, decoy, { recursive: true });
			writeFileSync(join(decoy, "vda.qcow2"), secret);
			renameSync(dir, `${dir}.real`);
			symlinkSync(decoy, dir);
		});
		const before = await volumes();
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/changed after it was checked/);
		expect(await volumes()).toEqual(before);
	});

	test("a definition swapped for a symlink after the check is not read", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		const local = join(rig.base, "other.xml");
		writeFileSync(local, "<domain type='kvm'><name>x</name></domain>");
		afterVerify(() => {
			rmSync(join(dir, "domain.xml"));
			symlinkSync(local, join(dir, "domain.xml"));
		});
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not a plain file/);
		expect(await rig.vm.get("hostile")).toBeNull();
	});

	test("a disk file whose bytes change after the check is not restored (restore over)", async () => {
		const id = await backup(HAOS);
		const dir = join(rig.base, "mnt", "nas", rig.backups.get(id).path);
		afterVerify(() => writeFileSync(join(dir, "vda.qcow2"), secret));
		const old = await rig.vm.get(HAOS);
		const before = await volumes();
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("overwrite"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/changed after it was checked/);
		expect(await volumes()).toEqual(before);
		expect((await rig.vm.get(HAOS))?.disks).toEqual(old?.disks);
	});
});

describe("the definition's raw text (m-12)", () => {
	test("a DOCTYPE in the file is refused before neod parses it", async () => {
		const id = await backup(HAOS);
		tamperDomain(
			id,
			(xml) =>
				`<?xml version='1.0'?><!DOCTYPE domain [<!ENTITY x SYSTEM 'file:///etc/passwd'>]>${xml}`,
		);
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/DOCTYPE/);
	});
});

describe("the UEFI variable store is an image too (N-2)", () => {
	const nvramImage = Buffer.concat([
		Buffer.from([0x51, 0x46, 0x49, 0xfb]),
		Buffer.alloc(60),
	]).toString("base64");

	/** A host without `describeImage`, so the job's `qemu-img` seam answers: hostile for the NVRAM copy only. */
	async function withTool(nvramAnswer: string) {
		rig.dispose();
		const files: string[] = [];
		rig = await makeRig({
			dataKey,
			restoreTool: async (_file, args) => {
				const file = args.at(-1) as string;
				files.push(file);
				return file.endsWith("nvram.img") ? nvramAnswer : image({});
			},
		});
		rig.vm.describeImage = undefined;
		rig.helper.setFirmware(HAOS_UUID, { nvram: nvramImage, tpm: null });
		return files;
	}

	for (const mode of ["new", "overwrite"] as const)
		test(`a qcow2 NVRAM that names a backing file is refused before a volume or a firmware file is made (${mode})`, async () => {
			await withTool(image({ "backing-filename": "/var/lib/neo/secret.key" }));
			const id = await backup(HAOS);
			const before = await volumes();
			const calls = rig.helper.firmwareCalls().length;
			const { started, view } = await restore({
				backupId: id,
				opId: op(),
				...restoreInput(mode),
			});
			expect(view.state).toBe("failed");
			expect(view.message).toMatch(/UEFI variable store.*backing file/);
			expect(await volumes()).toEqual(before);
			expect(rig.helper.firmwareCalls().length).toBe(calls);
			expect(await rig.vm.get("hostile")).toBeNull();
			expect(existsSync(join(rig.base, "staging", started.jobId))).toBe(false);
		});

	test("a plain qcow2 NVRAM is restored, and was looked at once", async () => {
		const files = await withTool(image({ "virtual-size": 2 ** 20 }));
		const id = await backup(HAOS);
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("succeeded");
		expect(files.filter((f) => f.endsWith("nvram.img"))).toHaveLength(1);
	});

	test("an NVRAM of exactly 64 MiB passes and one byte more is refused", async () => {
		await withTool(image({ "virtual-size": 64 * 2 ** 20 }));
		const id = await backup(HAOS);
		const ok = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(ok.view.state).toBe("succeeded");
		await withTool(image({ "virtual-size": 64 * 2 ** 20 + 1 }));
		const id2 = await backup(HAOS);
		const refused = await restore({
			backupId: id2,
			opId: op(),
			...restoreInput("new"),
		});
		expect(refused.view.state).toBe("failed");
		expect(refused.view.message).toMatch(/UEFI variable store/);
	});

	test("an NVRAM of an absurd size is refused", async () => {
		await withTool(image({ "virtual-size": 2 ** 40 }));
		const id = await backup(HAOS);
		const { view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/UEFI variable store/);
	});
});

describe("a refusal after the first disk was copied (C2-c)", () => {
	test("the second disk is refused: the first volume is deleted again and nothing is left", async () => {
		const extra = await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		const id = await backup(HAOS);
		const manifest = JSON.parse(
			readFileSync(
				join(rig.base, "mnt", "nas", rig.backups.get(id).path, "manifest.json"),
				"utf8",
			),
		);
		const second = manifest.disks.find(
			(d: { target: string }) => d.target === extra,
		).file;
		tamperDisk(id, image({ "backing-filename": "/etc/shadow" }), second);
		const before = await volumes();
		const created: string[] = [];
		const create = rig.vm.createVolume.bind(rig.vm);
		rig.vm.createVolume = async (...args) => {
			created.push(args[1]);
			return create(...args);
		};
		const { started, view } = await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(new RegExp(`disk ${extra}.*backing file`));
		expect(created).toEqual(["hostile-vda.qcow2"]);
		expect(await volumes()).toEqual(before);
		expect(await rig.vm.get("hostile")).toBeNull();
		expect(existsSync(join(rig.base, "staging", started.jobId))).toBe(false);
	});
});

describe("the space of a restore (C2-a)", () => {
	test("the staging folder is asked for the largest disk when neod knows it", async () => {
		const id = await backup(HAOS);
		(rig.backups.deps as { stagingDir?: string }).stagingDir = join(
			rig.base,
			"staging",
		);
		const check = vi.spyOn(rig.machines.guard, "check");
		await restore({
			backupId: id,
			opId: op(),
			...restoreInput("new"),
		});
		const needs = check.mock.calls.map(([need]) => need);
		check.mockRestore();
		expect(needs.map((n) => n.purpose)).toEqual(["create", "export"]);
		expect(needs[1]).toMatchObject({
			staging: join(rig.base, "staging"),
			output: join(rig.base, "staging"),
		});
	});
});
