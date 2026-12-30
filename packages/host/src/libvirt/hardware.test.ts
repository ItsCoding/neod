import { readFileSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec, VmCapabilities } from "../ports.js";
import { createDomains } from "./domains.js";
import { createHardware, type HardwareDeps } from "./hardware.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

const MIB = 2 ** 20;
const LINUX = fixture("dumpxml-linux-uefi.xml"); // aarch64, 2 vCPUs, 1024/512 MiB, disk vda + CD sda
const WIN11 = fixture("dumpxml-win11-tpm.xml"); // x86_64, UEFI Secure Boot, TPM
const FOREIGN = fixture("dumpxml-foreign-bios.xml");
const DISK0 = "fx-linux-disk0.qcow2";

interface Call {
	argv: string[];
	input?: string;
}

interface Rig {
	calls: Call[];
	/** The calls that are not reads. */
	changes: () => string[][];
	hw: ReturnType<typeof createHardware>;
	storageCalls: string[];
	state: { saved: string; live: string; domstate: string; capacity: number };
	reply: Record<
		string,
		(call: Call) => { code?: number; stdout?: string; stderr?: string } | void
	>;
}

const READS = new Set([
	"dumpxml",
	"domstate",
	"dominfo",
	"domblkinfo",
	"vol-info",
	"vol-dumpxml",
	"list",
	"vol-path",
]);

function rig(
	opts: {
		name?: string;
		saved?: string;
		live?: string;
		domstate?: string;
		bridges?: string[];
		volumes?: string[];
		failAttach?: boolean;
		/** The storage's resize changes nothing. */
		noGrowth?: boolean;
		/** What the look at an image says: which file it is, or a refusal. */
		look?: () => string | null;
	} = {},
): Rig {
	const name = opts.name ?? "fx-linux";
	const state = {
		saved: opts.saved ?? LINUX,
		live: opts.live ?? opts.saved ?? LINUX,
		domstate: opts.domstate ?? "shut off (unknown)",
		capacity: 64 * MIB,
	};
	const calls: Call[] = [];
	const storageCalls: string[] = [];
	const reply: Rig["reply"] = {};
	const exec: HostExec = async (_file, args, o) => {
		const argv = args.slice(2);
		const call: Call = { argv, input: o?.input };
		calls.push(call);
		const key = argv.join(" ");
		const custom = reply[argv[0] ?? ""]?.(call);
		if (custom) {
			return {
				code: custom.code ?? 0,
				stdout: custom.stdout ?? "",
				stderr: custom.stderr ?? "",
			};
		}
		const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
		if (key === `domstate --domain ${name} --reason`)
			return ok(`${state.domstate}\n`);
		if (key === `dumpxml --domain ${name} --inactive`) return ok(state.saved);
		if (key === `dumpxml --domain ${name}`)
			return ok(
				state.domstate.startsWith("shut off") ? state.saved : state.live,
			);
		if (key === `dominfo --domain ${name}`) return ok("Autostart: disable\n");
		if (key.startsWith(`domblkinfo --domain ${name} --device vda`))
			return ok(`Capacity:       ${state.capacity}\nAllocation:     1\n`);
		if (key.startsWith("domblkinfo")) return ok("Capacity: 0\nAllocation: 0\n");
		if (key.startsWith("vol-info --pool neo-vms --vol"))
			return ok(
				`Capacity:       ${state.capacity} bytes\nAllocation:     1 bytes\n`,
			);
		if (key.startsWith("vol-path --pool neo-iso --vol"))
			return ok(`/var/lib/libvirt/images/neo-iso/${argv[4]}\n`);
		if (key.startsWith("vol-path --pool neo-nas --vol"))
			return ok(`/mnt/nas/isos/${argv[4]}\n`);
		if (argv[0] === "attach-device" && opts.failAttach)
			return { code: 1, stdout: "", stderr: "error: no more slots" };
		if (key === "list --all --uuid --name")
			return ok(`6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61 ${name}\n`);
		// Writes succeed.
		if (
			[
				"setvcpus",
				"setmem",
				"setmaxmem",
				"autostart",
				"start",
				"destroy",
				"define",
				"blockresize",
				"vol-resize",
				"attach-device",
				"change-media",
				"update-device",
			].includes(argv[0] ?? "")
		)
			return ok();
		return { code: 1, stdout: "", stderr: `error: unscripted command: ${key}` };
	};
	const virsh = createVirsh(exec);
	const domains = createDomains(virsh);
	const storage: HardwareDeps["storage"] = {
		async lookAtImage() {
			return opts.look?.() ?? null;
		},
		async resizeVolume(pool, volume, bytes, format) {
			storageCalls.push(`resize ${pool} ${volume} ${bytes} ${format}`);
			// what the real one does: libvirt or the bytes grow the file (a test that wants no growth says so)
			if (!opts.noGrowth) state.capacity = bytes;
		},
		async volumes() {
			return (opts.volumes ?? []).map((v) => ({
				name: v,
				path: `/x/${v}`,
				format: "qcow2" as const,
				capacityBytes: 1,
				allocationBytes: 1,
				mtime: 0,
			}));
		},
		async createVolume(pool, volume, bytes, format) {
			storageCalls.push(`create ${pool} ${volume} ${bytes} ${format}`);
		},
		async deleteVolume(pool, volume) {
			storageCalls.push(`delete ${pool} ${volume}`);
		},
	};
	const caps = {
		bridges: opts.bridges ?? ["br0"],
	} as VmCapabilities;
	const hw = createHardware({
		virsh,
		domains,
		storage,
		capabilities: async () => caps,
	});
	return {
		calls,
		changes: () =>
			calls.filter((c) => !READS.has(c.argv[0] ?? "")).map((c) => c.argv),
		hw,
		storageCalls,
		state,
		reply,
	};
}

const RUNNING = "running (booted)";

describe("updateHardware", () => {
	test("vcpus on a stopped machine: maximum first, then the count, nothing pending", async () => {
		const r = rig();
		const result = await r.hw.updateHardware("fx-linux", { vcpus: 4 });
		expect(r.changes()).toEqual([
			[
				"setvcpus",
				"--domain",
				"fx-linux",
				"--count",
				"4",
				"--config",
				"--maximum",
			],
			["setvcpus", "--domain", "fx-linux", "--count", "4", "--config"],
		]);
		expect(result).toEqual({ appliedLive: ["vcpus"], pendingRestart: [] });
	});

	test("vcpus on a running machine are pending while the live XML keeps the old count", async () => {
		const r = rig({ domstate: RUNNING });
		r.reply.setvcpus = () => {
			r.state.saved = r.state.saved.replace(
				"<vcpu placement='static'>2</vcpu>",
				"<vcpu placement='static'>4</vcpu>",
			);
		};
		const result = await r.hw.updateHardware("fx-linux", { vcpus: 4 });
		expect(result.appliedLive).toEqual([]);
		expect(result.pendingRestart).toEqual(["vcpus"]);
	});

	test("memory: stopped uses --config only, running adds --live", async () => {
		const stopped = rig();
		await stopped.hw.updateHardware("fx-linux", { memoryMiB: 768 });
		expect(stopped.changes()).toEqual([
			["setmem", "--domain", "fx-linux", "--size", "768M", "--config"],
		]);
		const running = rig({ domstate: RUNNING });
		const result = await running.hw.updateHardware("fx-linux", {
			memoryMiB: 768,
		});
		expect(running.changes()).toEqual([
			[
				"setmem",
				"--domain",
				"fx-linux",
				"--size",
				"768M",
				"--config",
				"--live",
			],
		]);
		expect(result).toEqual({ appliedLive: ["memoryMiB"], pendingRestart: [] });
	});

	test("raising the maximum goes first, lowering it goes after the memory", async () => {
		const up = rig();
		await up.hw.updateHardware("fx-linux", {
			maxMemoryMiB: 4096,
			memoryMiB: 2048,
		});
		expect(up.changes().map((c) => c[0])).toEqual(["setmaxmem", "setmem"]);
		const down = rig();
		await down.hw.updateHardware("fx-linux", {
			maxMemoryMiB: 512,
			memoryMiB: 256,
		});
		expect(down.changes().map((c) => c[0])).toEqual(["setmem", "setmaxmem"]);
		expect(down.changes()[1]).toEqual([
			"setmaxmem",
			"--domain",
			"fx-linux",
			"--size",
			"512M",
			"--config",
		]);
	});

	test("maxMemory of a running machine is pending", async () => {
		const r = rig({ domstate: RUNNING });
		r.reply.setmaxmem = () => {
			r.state.saved = r.state.saved.replace(
				"<memory unit='KiB'>1048576</memory>",
				"<memory unit='KiB'>2097152</memory>",
			);
		};
		const result = await r.hw.updateHardware("fx-linux", {
			maxMemoryMiB: 2048,
		});
		expect(result.pendingRestart).toEqual(["maxMemory"]);
	});

	test("memory above the boot-time maximum of a running machine is INVALID before any change", async () => {
		const r = rig({ domstate: RUNNING });
		await expect(
			r.hw.updateHardware("fx-linux", { memoryMiB: 2048, maxMemoryMiB: 4096 }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "Raise the maximum first; it applies after a restart",
		});
		expect(r.changes()).toEqual([]);
	});

	test("memory above the maximum is INVALID", async () => {
		const r = rig();
		await expect(
			r.hw.updateHardware("fx-linux", { memoryMiB: 2048 }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.hw.updateHardware("fx-linux", { maxMemoryMiB: 256 }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.changes()).toEqual([]);
	});

	test.each([
		[true, ["autostart", "--domain", "fx-linux"]],
		[false, ["autostart", "--domain", "fx-linux", "--disable"]],
	])("autostart %s", async (enabled, argv) => {
		const r = rig({ domstate: RUNNING });
		const result = await r.hw.updateHardware("fx-linux", {
			autostart: enabled,
		});
		expect(r.changes()).toEqual([argv]);
		expect(result.appliedLive).toEqual(["autostart"]);
	});

	test("edits define the stripped inactive XML with the same uuid and never undefine", async () => {
		const withChain = LINUX.replace(
			"<target dev='vda' bus='virtio'/>",
			"<backingStore type='file'><format type='qcow2'/><source file='/x/old'/><backingStore/></backingStore>\n      <target dev='vda' bus='virtio'/>",
		);
		const r = rig({ saved: withChain });
		await r.hw.updateHardware("fx-linux", {
			bootOrder: ["cdrom", "disk"],
			keymap: "fr",
			video: "vga",
		});
		const define = r.calls.find((c) => c.argv[0] === "define");
		expect(define?.argv).toEqual(["define", "--file", "/dev/stdin"]);
		expect(define?.input).toContain("6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61");
		expect(define?.input).not.toContain("backingStore");
		expect(define?.input).toContain("keymap='fr'");
		expect(define?.input).toContain("<model type='vga'");
		expect(r.calls.some((c) => /undefine/.test(c.argv[0] ?? ""))).toBe(false);
		// the NVRAM element survives the round trip
		expect(define?.input).toContain("fx-linux_VARS.qcow2");
	});

	test("edits of a running machine are pending until the next start", async () => {
		const r = rig({ domstate: RUNNING });
		r.reply.define = (call) => {
			r.state.saved = call.input ?? r.state.saved;
		};
		const result = await r.hw.updateHardware("fx-linux", {
			keymap: "fr",
			video: "vga",
		});
		expect(result.pendingRestart.sort()).toEqual(["keymap", "video"]);
		expect(result.appliedLive).toEqual([]);
	});

	test("network: NAT and bridge, an unknown adapter is NOT_FOUND, a missing bridge is CONFLICT", async () => {
		const mac = "52:54:00:aa:bb:01";
		const r = rig();
		await r.hw.updateHardware("fx-linux", {
			network: { mac, source: { kind: "bridge", bridge: "br0" } },
		});
		expect(r.calls.find((c) => c.argv[0] === "define")?.input).toContain(
			"<source bridge='br0'/>",
		);
		await expect(
			r.hw.updateHardware("fx-linux", {
				network: { mac: "52:54:00:00:00:99", source: { kind: "nat" } },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const noBridge = rig({ bridges: [] });
		await expect(
			noBridge.hw.updateHardware("fx-linux", {
				network: { mac, source: { kind: "bridge", bridge: "br0" } },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(noBridge.changes()).toEqual([]);
	});

	test("secure boot on a running machine is CONFLICT and nothing changes", async () => {
		const r = rig({ name: "fx-win11", saved: WIN11, domstate: RUNNING });
		await expect(
			r.hw.updateHardware("fx-win11", {
				secureBoot: { enabled: false, resetNvram: true },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.changes()).toEqual([]);
	});

	test("secure boot: aarch64 is CONFLICT, BIOS is INVALID, a stopped x86_64 machine switches the firmware", async () => {
		const secure = { secureBoot: { enabled: true, resetNvram: true as const } };
		await expect(
			rig().hw.updateHardware("fx-linux", secure),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			rig({ name: "Foreign VM_1", saved: FOREIGN }).hw.updateHardware(
				"Foreign VM_1",
				secure,
			),
		).rejects.toMatchObject({ code: "INVALID" });
		const r = rig({ name: "fx-win11", saved: WIN11 });
		await r.hw.updateHardware("fx-win11", {
			secureBoot: { enabled: false, resetNvram: true },
		});
		const xml = r.calls.find((c) => c.argv[0] === "define")?.input ?? "";
		expect(xml).toContain("OVMF_CODE_4M.fd");
		expect(xml).not.toContain("secure='yes'");
		expect(xml).toContain("OVMF_VARS_4M.qcow2");
		expect(xml).toContain("<neo:resetNvram>1</neo:resetNvram>");
	});

	test("an edit that cannot be made stops before anything is changed", async () => {
		const noVnc = LINUX.replace(/<graphics[\s\S]*?<\/graphics>/, "");
		const r = rig({ saved: noVnc });
		await expect(
			r.hw.updateHardware("fx-linux", { vcpus: 4, keymap: "fr" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.changes()).toEqual([]);
	});

	test.each(["-x", "../x", "a\nb", "x".repeat(201)])(
		"a hostile name %j is INVALID before any command",
		async (name) => {
			const r = rig();
			await expect(
				r.hw.updateHardware(name, { vcpus: 2 }),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.calls).toEqual([]);
		},
	);

	test("an empty or unknown patch is INVALID", async () => {
		const r = rig();
		await expect(r.hw.updateHardware("fx-linux", {})).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			r.hw.updateHardware("fx-linux", { vcpus: 0 }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.hw.updateHardware("fx-linux", { bootOrder: ["disk", "disk"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});
});

describe("expandDisk", () => {
	test("a stopped disk grows through the storage's resize, with absolute bytes and the format its definition says", async () => {
		const r = rig();
		await r.hw.expandDisk("fx-linux", "vda", 128 * MIB);
		expect(r.storageCalls).toEqual([
			`resize neo-vms ${DISK0} ${128 * MIB} qcow2`,
		]);
		expect(r.changes()).toEqual([]);
	});

	// I-1: libvirt's `vol-resize` decides by the file's content; a guest writes the content of a raw disk
	test("a stopped raw disk is resized as raw, whatever its content looks like, and measured by its file", async () => {
		const raw = LINUX.replace("type='qcow2'", "type='raw'");
		expect(raw).not.toBe(LINUX);
		const r = rig({ saved: raw });
		// libvirt's capacity of the volume is what a header written by the guest claims; the file is 64 MiB
		r.reply["vol-dumpxml"] = () => ({
			stdout: `<volume><name>${DISK0}</name><capacity unit='bytes'>${2 * MIB}</capacity><allocation unit='bytes'>4096</allocation><physical unit='bytes'>${r.state.capacity}</physical><target><format type='qed'/></target></volume>`,
		});
		// 32 MiB is more than the claimed 2 MiB and less than the file: still a shrink
		await expect(
			r.hw.expandDisk("fx-linux", "vda", 32 * MIB),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "The new size must be larger than 64 MiB",
		});
		expect(r.storageCalls).toEqual([]);
		await r.hw.expandDisk("fx-linux", "vda", 128 * MIB);
		expect(r.storageCalls).toEqual([
			`resize neo-vms ${DISK0} ${128 * MIB} raw`,
		]);
		expect(r.changes()).toEqual([]);
	});

	test("a running disk grows through blockresize with absolute bytes", async () => {
		const r = rig({ domstate: RUNNING });
		r.reply.blockresize = () => {
			r.state.capacity = 128 * MIB;
		};
		await r.hw.expandDisk("fx-linux", "vda", 128 * MIB);
		expect(r.changes()).toEqual([
			[
				"blockresize",
				"--domain",
				"fx-linux",
				"--path",
				"vda",
				"--size",
				`${128 * MIB}b`,
			],
		]);
	});

	test.each([
		["the same size", 64 * MIB],
		["a smaller size", 32 * MIB],
	])(
		"%s is INVALID before any exec of a change, running and stopped",
		async (_n, bytes) => {
			for (const domstate of ["shut off (unknown)", RUNNING]) {
				const r = rig({ domstate });
				await expect(
					r.hw.expandDisk("fx-linux", "vda", bytes),
				).rejects.toMatchObject({
					code: "INVALID",
					message: "The new size must be larger than 64 MiB",
				});
				expect(r.changes()).toEqual([]);
			}
		},
	);

	test("the message names GiB for big disks", async () => {
		const r = rig();
		r.state.capacity = 40 * 2 ** 30;
		await expect(
			r.hw.expandDisk("fx-linux", "vda", 2 ** 30),
		).rejects.toMatchObject({
			message: "The new size must be larger than 40 GiB",
		});
	});

	test("a disk that did not grow is an INTERNAL error", async () => {
		const r = rig({ noGrowth: true });
		await expect(
			r.hw.expandDisk("fx-linux", "vda", 128 * MIB),
		).rejects.toMatchObject({ code: "INTERNAL" });
	});

	test.each([
		[
			"running, domblkinfo busy",
			RUNNING,
			"domblkinfo",
			"error: Timed out during operation: cannot acquire state change lock",
		],
		[
			"running, domblkinfo failing",
			RUNNING,
			"domblkinfo",
			"error: Failed to connect socket to '/var/run/libvirt/libvirt-sock'",
		],
		[
			"stopped, vol-info failing",
			"shut off (unknown)",
			"vol-info",
			"error: internal error: pool is busy",
		],
	])(
		"fails closed when the size cannot be read (%s): no resize is run",
		async (_n, domstate, command, stderr) => {
			const r = rig({ domstate });
			r.reply[command] = () => ({ code: 1, stderr });
			// 20 MiB would be a shrink of the 64 MiB disk, but the size reads as nothing at all.
			await expect(
				r.hw.expandDisk("fx-linux", "vda", 20 * MIB),
			).rejects.toBeInstanceOf(Error);
			expect(r.changes()).toEqual([]);
		},
	);

	test("a size of 0 from libvirt is no size either: no resize is run", async () => {
		const r = rig({ domstate: RUNNING });
		r.state.capacity = 0;
		await expect(
			r.hw.expandDisk("fx-linux", "vda", 20 * MIB),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.changes()).toEqual([]);
	});

	test.each(["-x", "vda --shrink", "../x", "a\nb", "x".repeat(40)])(
		"a hostile target %j is INVALID without any command",
		async (target) => {
			const r = rig();
			await expect(
				r.hw.expandDisk("fx-linux", target, 128 * MIB),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.calls).toEqual([]);
		},
	);

	test("an unknown disk is NOT_FOUND; sizes must be whole bytes", async () => {
		const r = rig();
		await expect(
			r.hw.expandDisk("fx-linux", "vdz", 128 * MIB),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(r.hw.expandDisk("fx-linux", "vda", 1.5)).rejects.toMatchObject(
			{
				code: "INVALID",
			},
		);
		await expect(
			r.hw.expandDisk("fx-linux", "vda", Number.NaN),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(r.changes()).toEqual([]);
	});
});

describe("materializeNvram", () => {
	const COPIED = LINUX.replace(
		"template='/usr/share/AAVMF/AAVMF_VARS.qcow2'",
		"template='/var/lib/libvirt/qemu/nvram/source-machine_VARS.qcow2'",
	);

	test("starts paused, stops again, and points the template at the stock file", async () => {
		const r = rig({ saved: COPIED });
		await r.hw.materializeNvram("fx-linux");
		expect(r.changes().map((c) => c.join(" "))).toEqual([
			"start --domain fx-linux --paused",
			"destroy --domain fx-linux",
			"define --file /dev/stdin",
		]);
		const define = r.calls.find((c) => c.argv[0] === "define");
		expect(define?.input).toContain(
			"template='/usr/share/AAVMF/AAVMF_VARS.qcow2'",
		);
		expect(define?.input).not.toContain("source-machine");
	});

	test("a failed destroy is reported and the template is left alone", async () => {
		const r = rig({ saved: COPIED });
		r.reply.destroy = () => ({ code: 1, stderr: "error: internal error" });
		await expect(r.hw.materializeNvram("fx-linux")).rejects.toMatchObject({
			code: "INTERNAL",
		});
		expect(r.calls.some((c) => c.argv[0] === "define")).toBe(false);
	});

	test("a running machine is CONFLICT and nothing is started", async () => {
		const r = rig({ saved: COPIED, domstate: RUNNING });
		await expect(r.hw.materializeNvram("fx-linux")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.changes()).toEqual([]);
	});

	test("a BIOS machine is left alone", async () => {
		const r = rig({ name: "Foreign VM_1", saved: FOREIGN });
		await r.hw.materializeNvram("Foreign VM_1");
		expect(r.changes()).toEqual([]);
	});
});

describe("addDisk", () => {
	test("a stopped machine gets vdb with the next free volume name, attached to the config only", async () => {
		const r = rig({ volumes: ["fx-linux-disk1.qcow2"] });
		const target = await r.hw.addDisk("fx-linux", 32 * MIB, "virtio");
		expect(target).toBe("vdb");
		// two disks and CDs defined: index 2 is the first name that is free
		expect(r.storageCalls).toEqual([
			`create neo-vms fx-linux-disk2.qcow2 ${32 * MIB} qcow2`,
		]);
		const attach = r.calls.find((c) => c.argv[0] === "attach-device");
		expect(attach?.argv).toEqual([
			"attach-device",
			"--domain",
			"fx-linux",
			"--file",
			"/dev/stdin",
			"--config",
		]);
		expect(attach?.input).toContain(
			"<source file='/var/lib/libvirt/images/neo-vms/fx-linux-disk2.qcow2'/>",
		);
		expect(attach?.input).toContain("<target dev='vdb' bus='virtio'/>");
		expect(attach?.input).toContain("discard='unmap'");
	});

	test("a running machine takes a virtio disk live", async () => {
		const r = rig({ domstate: RUNNING });
		await r.hw.addDisk("fx-linux", 32 * MIB, "virtio");
		expect(r.calls.find((c) => c.argv[0] === "attach-device")?.argv).toContain(
			"--live",
		);
	});

	// HOLDINGS rule 3 (I-2): the caller locks the new volume before it exists; the hot-plug opens it right after
	test("the new volume is claimed before it is made", async () => {
		const r = rig({ domstate: RUNNING });
		const claimed: string[][] = [];
		await r.hw.addDisk("fx-linux", 32 * MIB, "virtio", {
			claim: async (volumes) => {
				claimed.push([...volumes]);
				expect(r.storageCalls).toEqual([]);
			},
		});
		expect(claimed).toEqual([["fx-linux-disk1.qcow2"]]);
		expect(r.storageCalls).toEqual([
			`create neo-vms fx-linux-disk1.qcow2 ${32 * MIB} qcow2`,
		]);
	});

	test("sata on a running machine is CONFLICT before a volume is made", async () => {
		const r = rig({ domstate: RUNNING });
		await expect(
			r.hw.addDisk("fx-linux", 32 * MIB, "sata"),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "SATA and NVMe disks can be added while the machine is stopped",
		});
		expect(r.storageCalls).toEqual([]);
	});

	test("sata on a stopped machine takes the next sd letter", async () => {
		const r = rig();
		expect(await r.hw.addDisk("fx-linux", 32 * MIB, "sata")).toBe("sdb");
	});

	test("nvme is INVALID, sizes must be positive whole bytes", async () => {
		const r = rig();
		await expect(
			r.hw.addDisk("fx-linux", 32 * MIB, "nvme"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		for (const bytes of [0, -1, 1.5, Number.NaN])
			await expect(
				r.hw.addDisk("fx-linux", bytes, "virtio"),
			).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(r.storageCalls).toEqual([]);
	});

	test("a failed attach removes the volume it made", async () => {
		const r = rig({ failAttach: true });
		await expect(
			r.hw.addDisk("fx-linux", 32 * MIB, "virtio"),
		).rejects.toThrow();
		expect(r.storageCalls).toEqual([
			`create neo-vms fx-linux-disk1.qcow2 ${32 * MIB} qcow2`,
			"delete neo-vms fx-linux-disk1.qcow2",
		]);
	});

	test("a hostile name is INVALID without a volume", async () => {
		const r = rig();
		await expect(r.hw.addDisk("-x", 32 * MIB, "virtio")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(r.storageCalls).toEqual([]);
	});
});

describe("setCdrom", () => {
	const ISO = { pool: "neo-iso" as const, volume: "debian.iso" };

	test("a stopped machine changes the config only", async () => {
		const r = rig();
		await r.hw.setCdrom("fx-linux", "sda", ISO);
		expect(r.changes()).toEqual([
			[
				"change-media",
				"--domain",
				"fx-linux",
				"--path",
				"sda",
				"--update",
				"--source",
				"/var/lib/libvirt/images/neo-iso/debian.iso",
				"--config",
				"--force",
			],
		]);
	});

	test("a running machine inserts and ejects live and in the config", async () => {
		const r = rig({ domstate: RUNNING });
		await r.hw.setCdrom("fx-linux", "sda", ISO);
		await r.hw.setCdrom("fx-linux", null, null);
		expect(r.changes()).toEqual([
			[
				"change-media",
				"--domain",
				"fx-linux",
				"--path",
				"sda",
				"--update",
				"--source",
				"/var/lib/libvirt/images/neo-iso/debian.iso",
				"--config",
				"--live",
				"--force",
			],
			[
				"change-media",
				"--domain",
				"fx-linux",
				"--path",
				"sda",
				"--eject",
				"--config",
				"--live",
				"--force",
			],
		]);
	});

	test("ejecting an empty drive does nothing", async () => {
		const emptied = LINUX.replace(
			/\s*<source pool='neo-iso' volume='fx-dummy.iso'\/>/,
			"",
		);
		const r = rig({ saved: emptied });
		await r.hw.setCdrom("fx-linux", "sda", null);
		expect(r.changes()).toEqual([]);
	});

	test("a machine without a CD drive gets one while stopped (virtio-scsi on aarch64, SATA on x86_64)", async () => {
		const noCd = LINUX.replace(
			/<disk type='[a-z]+' device='cdrom'>[\s\S]*?<\/disk>/,
			"",
		);
		const r = rig({ saved: noCd });
		await r.hw.setCdrom("fx-linux", null, ISO);
		const attach = r.calls.find((c) => c.argv[0] === "attach-device");
		expect(attach?.argv).toEqual([
			"attach-device",
			"--domain",
			"fx-linux",
			"--file",
			"/dev/stdin",
			"--config",
		]);
		expect(attach?.input).toContain("device='cdrom'");
		expect(attach?.input).toContain("bus='scsi'");
		// a plain file in the pool directory: an external snapshot of the machine needs no eject
		expect(attach?.input).toContain("<disk type='file' device='cdrom'>");
		expect(attach?.input).toContain(
			"<source file='/var/lib/libvirt/images/neo-iso/debian.iso'/>",
		);
		expect(attach?.input).toContain("<readonly/>");

		const x86 = WIN11.replace(
			/<disk type='[a-z]+' device='cdrom'>[\s\S]*?<\/disk>/g,
			"",
		);
		const rx = rig({ name: "fx-win11", saved: x86 });
		await rx.hw.setCdrom("fx-win11", null, ISO);
		expect(
			rx.calls.find((c) => c.argv[0] === "attach-device")?.input,
		).toContain("bus='sata'");
	});

	test("no CD drive on a running machine is CONFLICT; ejecting from a machine without one is fine", async () => {
		const noCd = LINUX.replace(
			/<disk type='[a-z]+' device='cdrom'>[\s\S]*?<\/disk>/,
			"",
		);
		const r = rig({ saved: noCd, domstate: RUNNING });
		await expect(r.hw.setCdrom("fx-linux", null, ISO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Add a CD drive while the machine is stopped",
		});
		await r.hw.setCdrom("fx-linux", null, null);
		expect(r.changes()).toEqual([]);
	});

	test("an unknown drive is NOT_FOUND", async () => {
		const r = rig();
		await expect(r.hw.setCdrom("fx-linux", "sdq", ISO)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a NAS image keeps its label: the whole drive is rewritten with relabel='no'", async () => {
		const r = rig();
		await r.hw.setCdrom("fx-linux", "sda", {
			pool: "neo-nas",
			volume: "win.iso",
		});
		const update = r.calls.find((c) => c.argv[0] === "update-device");
		expect(update?.argv).toEqual([
			"update-device",
			"--domain",
			"fx-linux",
			"--file",
			"/dev/stdin",
			"--config",
			"--force",
		]);
		expect(update?.input).toContain("<source pool='neo-nas' volume='win.iso'>");
		expect(update?.input).toContain("<seclabel model='dac' relabel='no'/>");
		expect(update?.input).toContain("<target dev='sda' bus='scsi'/>");
	});

	test("an image that is a link is refused before libvirt is asked anything", async () => {
		const r = rig({
			look: () => {
				throw new NeoError("INVALID", "win.iso is a link");
			},
		});
		for (const pool of ["neo-nas", "neo-iso"] as const)
			await expect(
				r.hw.setCdrom("fx-linux", "sda", { pool, volume: "win.iso" }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(r.changes()).toEqual([]);
	});

	test("an image of a share that is swapped while it is inserted is taken out again", async () => {
		const ids = ["1:1", "1:2"];
		const r = rig({ look: () => ids.shift() ?? null });
		await expect(
			r.hw.setCdrom("fx-linux", "sda", { pool: "neo-nas", volume: "win.iso" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("the drive is empty"),
		});
		expect(r.changes().at(-1)).toContain("--eject");
	});

	test.each(["-x", "sda --force", "../x", "a\nb", "x".repeat(40)])(
		"a hostile drive %j is INVALID without any command",
		async (target) => {
			const r = rig();
			await expect(
				r.hw.setCdrom("fx-linux", target, null),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.calls).toEqual([]);
		},
	);

	test.each(["-x.iso", "../x.iso", "a b.iso", "a\nb.iso"])(
		"a hostile image %j is INVALID without any command",
		async (volume) => {
			const r = rig();
			await expect(
				r.hw.setCdrom("fx-linux", "sda", { pool: "neo-iso", volume }),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(r.calls).toEqual([]);
		},
	);
});

describe("runtimeDiff", () => {
	test("a running machine reports what differs and the memory that was asked of it", async () => {
		const r = rig({ domstate: RUNNING });
		r.state.live = LINUX.replace(
			"<currentMemory unit='KiB'>524288</currentMemory>",
			"<currentMemory unit='KiB'>1048576</currentMemory>",
		).replace(
			"<vcpu placement='static'>2</vcpu>",
			"<vcpu placement='static'>1</vcpu>",
		);
		expect(await r.hw.runtimeDiff("fx-linux")).toEqual({
			pendingRestart: ["vcpus"],
			memoryMiB: 512,
			clipboard: false,
			freedMemory: { now: false, next: false },
		});
	});

	test("freed memory that goes back from the next start on is said, and is no change that waits for a restart", async () => {
		const r = rig({ domstate: RUNNING });
		r.state.saved = LINUX.replace(
			"<memballoon model='virtio'",
			"$& freePageReporting='on'",
		);
		expect(await r.hw.runtimeDiff("fx-linux")).toMatchObject({
			pendingRestart: [],
			freedMemory: { now: false, next: true },
		});
	});
});

describe("clipboard", () => {
	test("on a stopped machine the channel is defined at once, nothing is pending", async () => {
		const r = rig();
		const result = await r.hw.updateHardware("fx-linux", { clipboard: true });
		const define = r.calls.find((c) => c.argv[0] === "define");
		expect(define?.input).toContain("<channel type='qemu-vdagent'>");
		expect(define?.input).toContain("<clipboard copypaste='yes'/>");
		expect(r.calls.some((c) => /undefine/.test(c.argv[0] ?? ""))).toBe(false);
		expect(result).toEqual({
			appliedLive: ["clipboard"],
			pendingRestart: [],
		});
	});

	test("on a running machine it waits for the restart, in both directions", async () => {
		const r = rig({ domstate: RUNNING });
		r.reply.define = (call) => {
			r.state.saved = call.input ?? r.state.saved;
		};
		const on = await r.hw.updateHardware("fx-linux", { clipboard: true });
		expect(on).toEqual({ appliedLive: [], pendingRestart: ["clipboard"] });
		expect(await r.hw.runtimeDiff("fx-linux")).toMatchObject({
			pendingRestart: ["clipboard"],
			clipboard: true,
		});
		// the running machine now has the channel; turning it off is pending too
		r.state.live = r.state.saved;
		const off = await r.hw.updateHardware("fx-linux", { clipboard: false });
		expect(off.pendingRestart).toEqual(["clipboard"]);
		expect(await r.hw.runtimeDiff("fx-linux")).toMatchObject({
			clipboard: false,
		});
	});

	test("a foreign machine can switch it too (only the channel is edited)", async () => {
		const r = rig({ name: "Foreign VM_1", saved: FOREIGN });
		await r.hw.updateHardware("Foreign VM_1", { clipboard: true });
		expect(r.calls.find((c) => c.argv[0] === "define")?.input).toContain(
			"qemu-vdagent",
		);
	});
});
