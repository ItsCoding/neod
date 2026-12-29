import { type DiskPoolName, NeoError, vmPoolDir } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createRealVm } from "../real/libvirt.js";
import { assertVolumeSelfContained, chainOf } from "./image-guard.js";
import { qcow2Header } from "./qcow2-fixture.js";

// The disks of machines on a data disk: every command that names a pool or a folder names the one of the disk. The libvirt here is a
// picture of one: it keeps machines and pools, and answers the commands the driver gives.

const DISK1 = vmPoolDir("neo-disk1");
const VMS = vmPoolDir("neo-vms");
const JOB = "abcdefghij12";

interface Machine {
	uuid: string;
	disks: {
		target: string;
		file: string;
		/** Named as a volume of a pool instead. */
		volume?: [pool: string, name: string];
		format?: string;
		extra?: string;
	}[];
	state?: "running" | "shut off";
	saved?: boolean;
	snapshots?: string[];
	/** The files behind the first disk while it runs. */
	backing?: string;
	/** The file the first disk has open, when the definition names another by now. */
	open?: string;
	/** What is in the `<source>` of the first disk. */
	inSource?: string;
}

const uuidOf = (n: number) =>
	`11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;

function xmlOf(name: string, m: Machine, live: boolean): string {
	return `<domain type='kvm'>
  <name>${name}</name>
  <uuid>${m.uuid}</uuid>
  <memory unit='KiB'>1048576</memory>
  <currentMemory unit='KiB'>1048576</currentMemory>
  <vcpu>1</vcpu>
  <os><type arch='x86_64' machine='q35'>hvm</type></os>
  <devices>
${m.disks
	.map(
		(
			d,
			i,
		) => `    <disk type='${d.file.startsWith("/dev/") ? "block" : "file"}' device='disk'>
      <driver name='qemu' type='${d.format ?? "qcow2"}'/>
      <source ${d.volume ? `pool='${d.volume[0]}' volume='${d.volume[1]}'/><x ` : ""}${d.file.startsWith("/dev/") ? "dev" : "file"}='${live && i === 0 && m.open ? m.open : d.file}'${i === 0 && m.inSource ? `>${m.inSource}</source>` : "/>"}${
				live && i === 0 && m.backing
					? `\n      <backingStore type='file'><format type='qcow2'/><source file='${m.backing}'/><backingStore/></backingStore>`
					: ""
			}
      <target dev='${d.target}' bus='virtio'/>${d.extra ?? ""}
    </disk>`,
	)
	.join("\n")}
  </devices>
</domain>`;
}

function rig(opts: {
	machines?: Record<string, Machine>;
	/** The pools that are defined, with their files; `active: false` for one that does not run. */
	pools?: Record<
		string,
		{ active?: boolean; files?: string[]; target?: string; autostart?: boolean }
	>;
	backing?: Record<string, string>;
}) {
	const machines = new Map(Object.entries(opts.machines ?? {}));
	const pools = new Map(
		Object.entries({ "neo-vms": {}, "neo-iso": {}, ...opts.pools }).map(
			([name, p]) => [
				name,
				{
					active: true,
					files: [] as string[],
					autostart: false,
					target: undefined as string | undefined,
					...p,
				},
			],
		),
	);
	const calls: string[] = [];
	const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
	const exec: HostExec = async (_file, args) => {
		const argv = args.slice(2);
		calls.push(argv.join(" "));
		const [command] = argv;
		const arg = (flag: string) => argv[argv.indexOf(flag) + 1] ?? "";
		const inactive = argv.includes("--inactive");
		const found = [...machines].find(
			([name, m]) => arg("--domain") === name || arg("--domain") === m.uuid,
		);
		const pool = pools.get(arg("--pool"));
		if (argv.includes("--domain") && !found)
			return fail("error: failed to get domain");
		if (argv.includes("--pool") && !pool)
			return fail("error: Storage pool not found");
		const state = found?.[1].state ?? "shut off";
		switch (command) {
			case "list":
				return ok(
					[...machines]
						.filter(([, m]) => argv.includes("--all") || m.state === "running")
						.map(([name, m]) =>
							argv.includes("--name") ? `${m.uuid} ${name}` : m.uuid,
						)
						.join("\n"),
				);
			case "dumpxml":
				return found ? ok(xmlOf(found[0], found[1], !inactive)) : fail("");
			case "managedsave-dumpxml":
				return found ? ok(xmlOf(found[0], found[1], false)) : fail("");
			case "domuuid":
				return ok(found?.[1].uuid);
			case "domstate":
				return ok(`${state} (${state === "running" ? "booted" : "shutdown"})`);
			case "dominfo":
				return ok(
					`State:          ${state}\nPersistent:     yes\nManaged save:   ${found?.[1].saved ? "yes" : "no"}\n`,
				);
			case "snapshot-list":
				return ok((found?.[1].snapshots ?? []).join("\n"));
			case "snapshot-dumpxml":
				return ok("<domainsnapshot><name>s</name></domainsnapshot>");
			case "pool-list":
				return argv.includes("--name")
					? ok(
							[...pools]
								.filter(([, p]) => p.active)
								.map(([name]) => name)
								.join("\n"),
						)
					: ok(
							[...pools]
								.map(
									([name, p]) =>
										` ${name}   ${p.active ? "active" : "inactive"}   no`,
								)
								.join("\n"),
						);
			case "pool-info":
				return ok(
					`State:          ${pool?.active ? "running" : "inactive"}\nAutostart:      ${pool?.autostart ? "yes" : "no"}\nCapacity:       1000\nAllocation:     400\nAvailable:      600\n`,
				);
			case "pool-dumpxml":
				return ok(
					`<pool><target><path>${pool?.target ?? vmPoolDir(arg("--pool") as DiskPoolName)}</path></target></pool>`,
				);
			case "pool-define-as":
				pools.set(arg("--name"), {
					active: false,
					files: [],
					autostart: false,
					target: undefined,
				});
				return ok();
			case "pool-start":
			case "pool-destroy":
				if (pool) pool.active = command === "pool-start";
				return ok();
			case "pool-refresh":
				return pool?.active
					? ok()
					: fail(`error: storage pool '${arg("--pool")}' is not active`);
			case "vol-list":
				return pool?.active
					? ok(
							` Name   Path\n-------\n${pool.files.map((f) => ` ${f}   /x/${f}`).join("\n")}`,
						)
					: fail(`error: storage pool '${arg("--pool")}' is not active`);
			case "vol-dumpxml": {
				const vol = arg("--vol");
				if (!pool?.files.includes(vol))
					return fail("error: Storage volume not found");
				const base = opts.backing?.[vol];
				return ok(
					`<volume><name>${vol}</name><capacity>1</capacity><physical>1</physical><target><path>/x</path><format type='qcow2'/></target>${base ? `<backingStore>\n<path>${base}</path></backingStore>` : ""}</volume>`,
				);
			}
			case "vol-delete":
				if (pool) pool.files = pool.files.filter((f) => f !== arg("--vol"));
				return ok();
			default:
				return ok();
		}
	};
	return { vm: createRealVm({ exec }), calls, pools };
}

const vm1 = (over: Partial<Machine> = {}): Machine => ({
	uuid: uuidOf(1),
	disks: [{ target: "vda", file: `${DISK1}/vm-1-disk0.qcow2` }],
	...over,
});

describe("the pool of a data disk", () => {
	test("is defined over its fixed folder and started, never started with the host", async () => {
		const r = rig({});
		await r.vm.setDiskPool("neo-disk1", true);
		expect(r.calls).toContain(
			`pool-define-as --name neo-disk1 --type dir --target ${DISK1}`,
		);
		expect(r.calls).toContain("pool-start --pool neo-disk1");
		expect(r.calls.some((c) => c.startsWith("pool-autostart"))).toBe(false);
		expect(r.calls.some((c) => c.startsWith("pool-build"))).toBe(false);
	});

	test("that somebody set to start with the host does not any more", async () => {
		const r = rig({
			pools: { "neo-disk1": { active: false, autostart: true } },
		});
		await r.vm.setDiskPool("neo-disk1", true);
		expect(r.calls).toContain("pool-autostart --pool neo-disk1 --disable");
	});

	test("is left alone when it is another folder's", async () => {
		const r = rig({
			pools: { "neo-disk1": { active: false, target: "/mnt/ssd" } },
		});
		await expect(r.vm.setDiskPool("neo-disk1", true)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.calls.some((c) => c.startsWith("pool-start"))).toBe(false);
	});

	test("stops without losing its definition; the pool of the system disk cannot be stopped", async () => {
		const r = rig({ pools: { "neo-disk1": {} } });
		await r.vm.setDiskPool("neo-disk1", false);
		expect(r.calls).toContain("pool-destroy --pool neo-disk1");
		expect(r.calls.some((c) => c.startsWith("pool-undefine"))).toBe(false);
		await expect(
			r.vm.setDiskPool("neo-vms" as DiskPoolName, false),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("of a disk that has gone does not hide the others", async () => {
		const r = rig({ pools: { "neo-disk1": { active: false } } });
		const pools = await r.vm.pools({ refresh: true });
		expect(pools.map((p) => [p.name, p.active, p.path])).toEqual([
			["neo-vms", true, VMS],
			["neo-iso", true, "/var/lib/libvirt/images/neo-iso"],
			["neo-disk1", false, DISK1],
		]);
	});
});

describe("what is made for a disk lies next to it", () => {
	test("an added disk goes to the pool asked for, under a name no disk of the machine has", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					disks: [{ target: "vda", file: `${VMS}/vm-1-disk1.qcow2` }],
				}),
			},
			pools: { "neo-disk1": {} },
		});
		expect(
			await r.vm.addDisk("vm-1", 2 ** 30, "virtio", { pool: "neo-disk1" }),
		).toBe("vdb");
		expect(r.calls.find((c) => c.startsWith("vol-create-as"))).toContain(
			"--pool neo-disk1 --name vm-1-disk2.qcow2",
		);
		await expect(
			r.vm.addDisk("vm-1", 2 ** 30, "virtio", { pool: "neo-iso" as never }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the overlays and the memory file of an external snapshot", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					state: "running",
					disks: [
						{ target: "vda", file: `${DISK1}/vm-1-disk0.raw`, format: "raw" },
						{ target: "vdb", file: `${VMS}/vm-1-disk1.raw`, format: "raw" },
					],
				}),
			},
			pools: { "neo-disk1": {} },
		});
		await r.vm
			.createSnapshot("vm-1", {
				snapshot: "before",
				description: "",
				memory: true,
			})
			.catch(() => undefined);
		const made = r.calls.find((c) => c.startsWith("snapshot-create-as")) ?? "";
		expect(made).toContain(
			`vda,snapshot=external,file=${DISK1}/vm-1-disk0.before.qcow2`,
		);
		expect(made).toContain(
			`vdb,snapshot=external,file=${VMS}/vm-1-disk1.before.qcow2`,
		);
		expect(made).toContain(
			`--memspec file=${DISK1}/vm-1.before.mem,snapshot=external`,
		);
	});

	test("the safety copy of auto-update, which is found and removed there", async () => {
		const r = rig({
			machines: { "vm-1": vm1({ state: "running" }) },
			pools: { "neo-disk1": { files: ["vm-1-disk0.neo-au-run1.qcow2"] } },
		});
		expect(await r.vm.safetySupport("vm-1")).toEqual({ ok: true });
		await r.vm.safetySnapshot("vm-1", "run1");
		expect(r.calls.find((c) => c.startsWith("snapshot-create-as"))).toContain(
			`file=${DISK1}/vm-1-disk0.neo-au-run1.qcow2`,
		);
		await r.vm.releaseSafetySnapshot("vm-1", "run1");
		expect(r.calls).toContain(
			"vol-delete --pool neo-disk1 --vol vm-1-disk0.neo-au-run1.qcow2",
		);
	});

	test("the working layer of a backup", async () => {
		const layer = `vm-1-disk0.neo-bk-${JOB}.qcow2`;
		const r = rig({
			machines: { "vm-1": vm1({ state: "running" }) },
			pools: { "neo-disk1": {} },
		});
		const made = await r.vm.beginBackupSnapshot("vm-1", JOB, ["vda"]);
		expect(made.disks[0]?.basePath).toBe(`${DISK1}/vm-1-disk0.qcow2`);
		expect(r.calls.find((c) => c.startsWith("snapshot-create-as"))).toContain(
			`vda,snapshot=external,file=${DISK1}/${layer}`,
		);
	});

	test("the scratch copy of a backup", async () => {
		const r = rig({
			machines: { "vm-1": vm1() },
			pools: { "neo-disk1": { files: ["vm-1-disk0.qcow2"] } },
		});
		await r.vm
			.backupDisk("vm-1", "vda", { id: JOB, quiesce: false, scratchDir: DISK1 })
			.catch(() => undefined);
		expect(r.calls.find((c) => c.startsWith("vol-create-from"))).toContain(
			"--pool neo-disk1 --file /dev/stdin --inputpool neo-disk1 --vol vm-1-disk0.qcow2",
		);
		await expect(
			r.vm.backupDisk("vm-1", "vda", {
				id: JOB,
				quiesce: false,
				scratchDir: "/srv/disks/disk1",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("two files of one name in two places are two files", () => {
	const layer = `vm-1-disk0.neo-bk-${JOB}.qcow2`;

	test("layers are listed, read and removed by pool and name", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({ disks: [{ target: "vda", file: `${DISK1}/${layer}` }] }),
			},
			pools: { "neo-vms": { files: [layer] }, "neo-disk1": { files: [layer] } },
		});
		expect(await r.vm.backupOverlays()).toEqual([
			{ id: JOB, volume: layer, machine: null },
			{ id: JOB, volume: `neo-disk1/${layer}`, machine: "vm-1" },
		]);
	});

	test("a delete of the machine takes its files and leaves the ones of the same name elsewhere", async () => {
		const r = rig({
			machines: { "vm-1": vm1() },
			pools: {
				"neo-vms": { files: ["vm-1-disk0.qcow2"] },
				"neo-disk1": { files: ["vm-1-disk0.qcow2", "vm-1.before.mem"] },
			},
		});
		await r.vm.deleteMachine("vm-1", { deleteDisks: true });
		expect(r.pools.get("neo-vms")?.files).toEqual(["vm-1-disk0.qcow2"]);
		expect(r.pools.get("neo-disk1")?.files).toEqual([]);
	});

	test("nothing of the machine is taken away while its data disk is away", async () => {
		const r = rig({
			machines: { "vm-1": vm1() },
			pools: { "neo-disk1": { active: false } },
		});
		await expect(
			r.vm.deleteMachine("vm-1", { deleteDisks: true }),
		).rejects.toBeInstanceOf(NeoError);
		expect(r.calls.some((c) => c.startsWith("undefine"))).toBe(false);
	});
});

describe("diskFacts", () => {
	const at = "/mnt/ssd/vm-1.qcow2";

	test("says what the definition says, and who else names the file", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					disks: [
						{ target: "vda", file: at, format: "raw", extra: "<shareable/>" },
					],
					saved: true,
					snapshots: ["one"],
				}),
				"vm-2": {
					uuid: uuidOf(2),
					disks: [{ target: "vda", file: `${VMS}/vm-2.qcow2` }],
				},
				"vm-3": {
					uuid: uuidOf(3),
					state: "running",
					disks: [{ target: "vda", file: `${VMS}/vm-3.qcow2` }],
					backing: at,
				},
			},
		});
		expect(await r.vm.diskFacts("vm-1", "vda")).toEqual({
			uuid: uuidOf(1),
			running: false,
			path: at,
			livePath: null,
			sourceParts: [],
			type: "file",
			format: "raw",
			readonly: false,
			shareable: true,
			savedState: true,
			snapshots: 1,
			others: ["vm-3"],
		});
	});

	test("finds the machine that names the file as a volume of a pool somebody else made", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({ disks: [{ target: "vda", file: at }] }),
				"vm-2": {
					uuid: uuidOf(2),
					disks: [{ target: "vda", file: "", volume: ["ssd", "vm-1.qcow2"] }],
				},
				"vm-3": {
					uuid: uuidOf(3),
					disks: [{ target: "vda", file: "", volume: ["ssd", "vm-3.qcow2"] }],
				},
			},
			pools: { ssd: { target: "/mnt/ssd/" } },
		});
		expect((await r.vm.diskFacts("vm-1", "vda")).others).toEqual(["vm-2"]);
	});

	test("a machine that runs has the file open it was started with, whatever its definition says by now", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					state: "running",
					disks: [{ target: "vda", file: `${VMS}/vm-1.qcow2` }],
					open: at,
				}),
			},
		});
		expect(await r.vm.diskFacts("vm-1", "vda")).toMatchObject({
			path: `${VMS}/vm-1.qcow2`,
			livePath: at,
		});
	});

	test("what else the definition says of the file is named, wherever the encryption is written", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					disks: [
						{
							target: "vda",
							file: at,
							format: "raw",
							extra: "<encryption format='luks'/>",
						},
					],
					inSource:
						"<slices><slice type='storage' offset='0' size='9'/></slices>",
				}),
			},
		});
		expect((await r.vm.diskFacts("vm-1", "vda")).sourceParts).toEqual([
			"slices",
			"encryption",
		]);
	});

	test("a device is a device, and a disk that is not there is said so", async () => {
		const r = rig({
			machines: {
				"vm-1": vm1({
					state: "running",
					disks: [{ target: "vda", file: "/dev/sdb", format: "raw" }],
				}),
			},
		});
		expect(await r.vm.diskFacts("vm-1", "vda")).toMatchObject({
			type: "block",
			path: "/dev/sdb",
			running: true,
		});
		await expect(r.vm.diskFacts("vm-1", "vdb")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(r.vm.diskFacts("vm-1", "../x")).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("the look at a qcow2 image on a data disk", () => {
	const reads = (backing: string | null) => ({
		async readVolume(pool: string, name: string) {
			const data =
				name === "top.qcow2"
					? qcow2Header({
							sizeBytes: 1024,
							...(backing ? { backing, backingFormat: "qcow2" } : {}),
						})
					: qcow2Header({ sizeBytes: 1024 });
			if (pool !== "neo-disk1") throw new NeoError("NOT_FOUND", "not there");
			const { Readable } = await import("node:stream");
			return { bytes: data.length, stream: Readable.from([data]) };
		},
	});

	test("follows a base in its own pool only", async () => {
		for (const base of ["base.qcow2", `${DISK1}/base.qcow2`])
			expect(
				await assertVolumeSelfContained(
					reads(base) as never,
					"neo-disk1",
					"top.qcow2",
					"qcow2",
				),
				base,
			).toEqual(["neo-disk1/top.qcow2", "neo-disk1/base.qcow2"]);
		for (const base of [
			`${VMS}/base.qcow2`,
			"/etc/shadow",
			`${DISK1}/../drop/x.qcow2`,
			"/srv/disks/disk2/neod/machines/base.qcow2",
		])
			await expect(
				assertVolumeSelfContained(
					reads(base) as never,
					"neo-disk1",
					"top.qcow2",
					"qcow2",
				),
				base,
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("what a disk holds on to is named with its pool", async () => {
		expect(
			await chainOf(
				reads("base.qcow2") as never,
				"neo-disk1/top.qcow2",
				"qcow2",
			),
		).toEqual([
			{ pool: "neo-disk1", name: "top.qcow2", qcow2: true },
			{ pool: "neo-disk1", name: "base.qcow2", qcow2: true },
		]);
	});
});
