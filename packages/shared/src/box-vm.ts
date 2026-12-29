import { z } from "zod";
import { FIRMWARE_MAX_BYTES, FirmwareFileName } from "./backups.js";
import type { AgentOpTable } from "./boxes.js";
import { NeoErrorCode } from "./errors.js";
import { BoxId } from "./ids.js";
import { JobId } from "./jobs.js";
import {
	BootDevice,
	DiskBus,
	DiskTarget,
	DomainName,
	DriveTarget,
	HardwarePatch,
	HardwareResult,
	ImageRef,
	IsoName,
	Keymap,
	MacAddress,
	Machine,
	MachineDetail,
	MachineUuid,
	NasPoolName,
	PowerAction,
	Preset,
	Snapshot,
	SnapshotName,
	VideoModel,
} from "./machines.js";
import { GuestExecRequest, GuestExecResult, InputEvent } from "./vm-input.js";

// The virtual machine operations of the agent on a second box (second-box phase 2). Every method of the VM driver (packages/host
// ports.ts) has one; box 1's `RemoteVmDriver` calls them and the agent answers them with the box's own driver (apps/server/src/agent/
// vm-ops.ts). A name, a pool or a volume is checked against the same schemas as everywhere else, and again by the driver. Nothing here
// takes a path of the other side: a file is always streamed. `setNasPools` and the NAS pools stay on box 1 (phase 5).

const HOUR_MS = 3_600_000;
/** Hours-long work: clones and copies of big images, a snapshot with memory. */
const LONG_MS = 6 * HOUR_MS;
const SHORT_ACTION_MS = 120_000;

const count = z.number().int().min(0);
const Bytes = z
	.number()
	.int()
	.min(0)
	.max(2 ** 50);
const Volume = IsoName;

/** The files of a pool: the NAS pools stay on box 1 until phase 5, so the agent answers them with an error and never reads them. */
/** Data disks are on this server only: no pool of one goes to another box or comes from it. */
const Pool = z.union([z.enum(["neo-vms", "neo-iso"]), NasPoolName]);
const DiskFormatWire = z.enum(["qcow2", "raw"]);

const Name = z.strictObject({ name: DomainName });
const Nothing = z.null();

/**
 * The UEFI variables and TPM state of a machine as the two firmware operations move them: only the sizes are in the line, the bytes
 * follow it (nvram first, then each TPM file in the order given). A control line holds 1 MiB at most, and the files of an aarch64
 * machine are far more than that once they are base64, so they never go through `helper.call`.
 */
export const FirmwareShape = z.strictObject({
	nvram: Bytes.max(FIRMWARE_MAX_BYTES).nullable(),
	tpm: z
		.array(
			z.strictObject({
				name: FirmwareFileName,
				bytes: Bytes.max(FIRMWARE_MAX_BYTES),
			}),
		)
		.max(32)
		.nullable(),
});
export type FirmwareShape = z.infer<typeof FirmwareShape>;

export const VmCapabilitiesWire = z.object({
	arch: z.enum(["x86_64", "aarch64"]),
	accel: z.enum(["kvm", "tcg"]),
	libvirtVersion: z.string().max(100),
	qemuVersion: z.string().max(100),
	hostThreads: count,
	hostMemoryMiB: count,
	bridges: z.array(z.string().max(40)).max(64),
	natAvailable: z.boolean(),
	presets: z.array(Preset).max(8),
	secureBoot: z.boolean(),
	tpmLiveSnapshots: z.boolean(),
	host: z
		.strictObject({
			cpu: z.strictObject({
				vendor: z.string().max(60).nullable(),
				model: z.string().max(100).nullable(),
				features: z.array(z.string().max(40)).max(512),
				models: z.array(z.string().max(60)).max(512),
			}),
			uefi: z.boolean(),
			tpm: z.boolean(),
			gateway: z
				.strictObject({
					address: z.string().max(45),
					mac: z.string().max(17).nullable(),
				})
				.nullable(),
		})
		.optional(),
});

export const PoolInfoWire = z.object({
	name: z.string().max(100),
	path: z.string().max(500),
	active: z.boolean(),
	capacityBytes: count,
	allocationBytes: count,
	availableBytes: count,
});

export const VolumeInfoWire = z.object({
	name: z.string().max(300),
	path: z.string().max(600),
	format: z.string().max(40),
	capacityBytes: count,
	allocationBytes: count,
	mtime: z.number().nullable(),
});

export const DomainStatsWire = z.object({
	name: DomainName,
	uuid: z.string().max(64),
	state: z.number().int(),
	at: z.number(),
	cpuTimeNs: z.number(),
	vcpus: count,
	balloonCurrentKiB: z.number().nullable(),
	balloonAvailableKiB: z.number().nullable(),
	balloonUnusedKiB: z.number().nullable(),
	blockRdBytes: z.number(),
	blockWrBytes: z.number(),
	netRxBytes: z.number(),
	netTxBytes: z.number(),
});

/** The only NVRAM template a definition may name: a UEFI variable file libvirt keeps (a clone's boot entries come from the source's). */
export const NVRAM_TEMPLATE_PATH =
	/^\/var\/lib\/libvirt\/qemu\/nvram\/[A-Za-z0-9._-]{1,200}_VARS\.qcow2$/;

export const DomainSpecWire = z.strictObject({
	name: DomainName,
	uuid: MachineUuid,
	title: z.string().max(200).nullable(),
	arch: z.enum(["x86_64", "aarch64"]),
	accel: z.enum(["kvm", "tcg"]),
	preset: Preset,
	vcpus: z.number().int().min(1).max(4096),
	memoryMiB: z
		.number()
		.int()
		.min(1)
		.max(2 ** 24),
	maxMemoryMiB: z
		.number()
		.int()
		.min(1)
		.max(2 ** 24),
	firmware: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("bios") }),
		z.strictObject({
			kind: z.literal("uefi"),
			secureBoot: z.boolean(),
			nvramTemplate: z.string().regex(NVRAM_TEMPLATE_PATH).optional(),
		}),
	]),
	tpm: z.boolean(),
	disks: z
		.array(
			z.strictObject({
				target: DriveTarget,
				bus: DiskBus,
				pool: z.literal("neo-vms"),
				volume: Volume,
				format: z.enum(["qcow2", "raw"]),
			}),
		)
		.max(32),
	cdroms: z
		.array(z.strictObject({ target: DriveTarget, image: ImageRef.nullable() }))
		.max(8),
	nics: z
		.array(
			z.strictObject({
				mac: MacAddress,
				model: z.enum(["virtio", "e1000e"]),
				source: z.discriminatedUnion("kind", [
					z.strictObject({
						kind: z.literal("bridge"),
						bridge: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/),
					}),
					z.strictObject({ kind: z.literal("nat") }),
				]),
			}),
		)
		.max(8),
	keymap: Keymap,
	video: VideoModel,
	bootOrder: z.array(BootDevice).max(3),
	clipboard: z.boolean(),
	createdAt: z.number().int().min(0),
	box: BoxId.optional(),
});

/** What the driver's `watch` tells: pushed on the control session as the event `vm.event`. */
export const VmEventWire = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("domain"),
		name: z.string().max(200),
		event: z.string().max(100),
		detail: z.string().max(300),
		at: z.number(),
	}),
	z.strictObject({ type: z.literal("resync") }),
	z.strictObject({
		type: z.literal("notice"),
		name: z.string().max(200),
		code: z.string().max(100),
		message: z.string().max(500),
	}),
]);
export const VM_EVENT_TOPIC = "vm.event";

const Safety = z.discriminatedUnion("ok", [
	z.strictObject({ ok: z.literal(true) }),
	z.strictObject({
		ok: z.literal(false),
		reason: z.string().max(500),
		leftover: z.boolean().optional(),
		leftoverId: z.string().max(100).optional(),
	}),
]);

const VolumeRef = z.strictObject({ pool: Pool, name: Volume });
const Xml = z
	.string()
	.min(1)
	.max(256 * 1024);

/**
 * The line after the bytes of a write (`vm.volume.write`, `vm.guest.write`): the bytes arrived and were written, or why not. The
 * agent only sends it once exactly the announced number of bytes has come in; it never repeats anything the other side sent.
 */
export const VmWriteDone = z.union([
	z.strictObject({
		done: z.literal(true),
		/** Firmware state only: the folder of the older files the box set aside while it wrote (see `FirmwareWriteResult`). */
		kept: z.string().max(200).optional(),
	}),
	z.strictObject({
		failed: z.strictObject({
			code: NeoErrorCode,
			message: z.string().max(500),
		}),
	}),
]);
export type VmWriteDone = z.infer<typeof VmWriteDone>;

/** The progress line of a copy: percent, or the single mark that the copy point of a backup is fixed. */
export const VmProgressWire = z.union([
	z.strictObject({ percent: z.number().min(0).max(100) }),
	z.strictObject({ begun: z.literal(true) }),
]);
export type VmProgressWire = z.infer<typeof VmProgressWire>;

// ---- The layer of a backup that reads a machine's disks in place ----
//
// A unit of the box (`vm-layer`, apps/server/src/agent/layer-ops.ts) makes the layer, watches it and merges it back, so that it does
// not depend on the connection to box 1. No operation takes or returns a path, and each one that names a machine checks on the box that
// name and uuid belong together. Every sentence for the owner is a result field (the text of an error is cut short on box 1), cut to
// its length on the box.

/** The lengths the words of a box about a layer are cut to, on the box. */
export const LAYER_TEXT = { REASON: 500, MESSAGE: 1000 } as const;

export const LayerPhase = z.enum(["held", "merging", "ended"]);
export type LayerPhase = z.infer<typeof LayerPhase>;
/** Why a layer ends: box 1 asked, box 1 did not renew in time (or the longest hold), no room, or the unit was stopped. */
export const LayerCause = z.enum(["asked", "lease", "room", "stopped"]);
export type LayerCause = z.infer<typeof LayerCause>;
export const LayerResult = z.enum(["merged", "part", "nothing", "failed"]);
export type LayerResult = z.infer<typeof LayerResult>;

export const LayerEndWire = z.strictObject({
	result: LayerResult,
	cause: LayerCause,
	message: z.string().max(LAYER_TEXT.MESSAGE),
	/** Commands the owner has to run on the box before the layer can be merged; empty when there are none. */
	ownerStep: z.string().max(LAYER_TEXT.MESSAGE),
});
export type LayerEndWire = z.infer<typeof LayerEndWire>;

const LayerTargets = z.array(DiskTarget).min(1).max(32);
const Reason = z.string().max(LAYER_TEXT.REASON);
/** A name as the box's libvirt has it (a machine neod did not make may have one `DomainName` refuses). */
const AnyName = z.string().max(300);

/** The merge may take hours (the driver gives each disk 6 h); the operation waits a little longer. */
const MERGE_WAIT_MS = LONG_MS + 10 * 60_000;

export const LAYER_OPS = {
	"vm.layer.support": {
		args: z.strictObject({
			name: DomainName,
			uuid: MachineUuid,
			targets: LayerTargets,
		}),
		result: z.union([
			z.strictObject({ ok: z.literal(true) }),
			z.strictObject({
				ok: z.literal(false),
				reason: Reason,
				leftoverId: z.string().max(100).optional(),
			}),
		]),
		mode: "call",
		timeoutMs: 60_000,
	},
	// `id` is the backup job's: the unit of that id makes the layer and holds it. Asked again with the same id it answers the same.
	"vm.layer.begin": {
		args: z.strictObject({
			id: JobId,
			name: DomainName,
			uuid: MachineUuid,
			targets: LayerTargets,
			/** Free room the machine storage must have before the snapshot (on top of what layers take already). */
			floorBytes: Bytes,
		}),
		result: z.union([
			z.strictObject({
				ok: z.literal(true),
				disks: z
					.array(
						z.strictObject({
							target: DiskTarget,
							base: z.string().max(300),
							overlay: z.string().max(300),
						}),
					)
					.max(32),
			}),
			z.strictObject({
				ok: z.literal(false),
				reason: Reason,
				/** It passes by itself (a copy or another operation holds the storage or a disk): box 1 waits and asks again. */
				busy: z.literal(true).optional(),
			}),
		]),
		mode: "call",
		timeoutMs: 15 * 60_000,
	},
	// renews the lease
	"vm.layer.keep": {
		args: z.strictObject({ id: JobId }),
		result: z.strictObject({
			phase: LayerPhase,
			cause: LayerCause.nullable(),
			overlayBytes: Bytes,
			freeBytes: Bytes,
		}),
	},
	// may be asked again at any time and gives the same answer; cutting it never stops the merge
	"vm.layer.end": {
		args: z.strictObject({ id: JobId }),
		result: LayerEndWire,
		mode: "call",
		timeoutMs: MERGE_WAIT_MS,
	},
	"vm.layer.list": {
		args: z.strictObject({}),
		// a call: an agent without it ends only that session, and the recovery asks every box for it
		mode: "call",
		result: z.strictObject({
			layers: z
				.array(
					z.strictObject({
						id: z.string().max(100),
						volume: z.string().max(300).nullable(),
						machine: AnyName.nullable(),
						/** A unit of the box works on it right now. */
						held: z.boolean(),
					}),
				)
				.max(2000),
			/** Machines whose disk files cannot all be followed: a layer may lie under one of them. */
			unread: z.array(AnyName).max(2000),
		}),
		timeoutMs: 120_000,
	},
	// merges a layer that was left behind (`id` is the run that made it), in a unit of its own
	"vm.layer.merge": {
		args: z.strictObject({ id: JobId, name: DomainName, uuid: MachineUuid }),
		result: LayerEndWire,
		mode: "call",
		timeoutMs: MERGE_WAIT_MS,
	},
	// removes (or only looks at) a layer no machine uses
	"vm.layer.remove": {
		args: z.strictObject({ volume: Volume, remove: z.boolean() }),
		result: z.strictObject({
			outcome: z.enum(["data", "used", "busy", "empty", "removed", "unread"]),
			/** With "unread": the machines that keep it from being called unused. */
			machines: z.array(AnyName).max(2000),
		}),
		mode: "call",
		timeoutMs: 60_000,
	},
} as const satisfies AgentOpTable;

export type LayerOp = keyof typeof LAYER_OPS;

export const VM_OPS = {
	...LAYER_OPS,
	"vm.capabilities": { args: z.strictObject({}), result: VmCapabilitiesWire },
	"vm.list": { args: z.strictObject({}), result: z.array(Machine).max(2000) },
	"vm.get": { args: Name, result: MachineDetail.nullable() },
	"vm.power": {
		args: z.strictObject({ name: DomainName, action: PowerAction }),
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.define": {
		args: z.strictObject({ spec: DomainSpecWire }),
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.delete": {
		args: z.strictObject({
			name: DomainName,
			deleteDisks: z.boolean(),
			/** Refuse a machine that is not off, instead of forcing it off. */
			onlyOff: z.boolean().optional(),
		}),
		result: Nothing,
		timeoutMs: 600_000,
	},
	"vm.dumpxml": { args: Name, result: z.strictObject({ xml: Xml }) },
	"vm.definexml": {
		args: z.strictObject({ xml: Xml, mode: z.enum(["create", "replace"]) }),
		result: z.strictObject({ name: DomainName, uuid: MachineUuid }),
		timeoutMs: SHORT_ACTION_MS,
	},
	// a call: an agent without it ends only that session, and every machine of a box is asked about
	"vm.freedmemory": {
		args: Name,
		result: z.discriminatedUnion("outcome", [
			z.strictObject({ outcome: z.literal("added"), reason: z.null() }),
			z.strictObject({ outcome: z.literal("unchanged"), reason: z.null() }),
			z.strictObject({
				outcome: z.literal("left"),
				reason: z.string().max(300),
			}),
		]),
		mode: "call",
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.nvram.materialize": {
		args: Name,
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.title": {
		args: z.strictObject({
			name: DomainName,
			title: z.string().max(200).nullable(),
		}),
		result: Nothing,
	},
	"vm.retire": {
		args: Name,
		result: z.strictObject({ xml: Xml }),
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.pools": {
		args: z.strictObject({ refresh: z.boolean().optional() }),
		result: z.array(PoolInfoWire).max(64),
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.volumes": {
		args: z.strictObject({ pool: Pool, refresh: z.boolean().optional() }),
		result: z.array(VolumeInfoWire).max(5000),
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.volume.create": {
		args: z.strictObject({
			pool: Pool,
			name: Volume,
			capacityBytes: Bytes,
			format: z.enum(["qcow2", "raw"]),
			// a raw volume that takes nothing until it is written
			sparse: z.boolean().optional(),
		}),
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.volume.delete": {
		args: VolumeRef,
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	// The machines of the box that hold a volume, by every definition the box keeps for them (the clean-up asks before it removes).
	"vm.volume.holders": {
		args: VolumeRef,
		result: z.strictObject({ machines: z.array(DomainName).max(2000) }),
		timeoutMs: SHORT_ACTION_MS,
	},
	// The machines of the box that own the UEFI variables file of a name or the TPM state of a UUID, by every definition the box keeps for
	// them (a move and a restore ask before they put such files there). Names only; nothing is changed.
	"vm.firmware.holders": {
		args: z.strictObject({ name: DomainName, uuid: MachineUuid }),
		result: z.strictObject({ machines: z.array(DomainName).max(2000) }),
		timeoutMs: SHORT_ACTION_MS,
	},
	// What was written to the machine storage is made durable (`sync -f` on its file system, as the agent's own account, no root). The box
	// gives up after `waitMs` and says so; the panel waits a little longer than that.
	"vm.pool.flush": {
		args: z.strictObject({
			pool: z.literal("neo-vms"),
			waitMs: z.number().int().min(1_000).max(LONG_MS),
		}),
		result: Nothing,
		timeoutMs: LONG_MS,
	},
	// The format of the volume is the caller's word (what it was made as, or what the disk that uses it says): the box never decides
	// it by the content.
	"vm.volume.resize": {
		args: z.strictObject({
			pool: Pool,
			name: Volume,
			capacityBytes: Bytes,
			format: DiskFormatWire,
		}),
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.volume.clone": {
		args: z.strictObject({
			pool: Pool,
			from: Volume,
			to: Volume,
			format: DiskFormatWire,
		}),
		result: Nothing,
		mode: "call",
		progress: VmProgressWire,
		timeoutMs: LONG_MS,
	},
	"vm.volume.convert": {
		args: z.strictObject({
			from: z.strictObject({
				pool: Pool,
				volume: Volume,
				format: DiskFormatWire,
			}),
			to: z.strictObject({
				pool: Pool,
				volume: Volume,
				format: DiskFormatWire,
			}),
		}),
		result: Nothing,
		mode: "call",
		progress: VmProgressWire,
		timeoutMs: LONG_MS,
	},
	// The bytes of a volume's file: the answer says how many, and that many bytes follow.
	"vm.volume.read": {
		args: VolumeRef,
		result: z.strictObject({ bytes: Bytes }),
		mode: "stream",
	},
	// `bytes` bytes follow the answer and are written into the volume, which exists and is large enough.
	"vm.volume.write": {
		args: z.strictObject({
			pool: Pool,
			name: Volume,
			bytes: Bytes,
			// where in the file they land (a copy that leaves the empty parts of a disk out); the start of the file when absent
			offset: Bytes.optional(),
		}),
		result: Nothing,
		mode: "stream",
	},
	// The machine's UEFI variables and TPM state (the helper's `vm.firmware.read`): the answer names the files and their sizes, the
	// bytes follow. `skipped` is what the helper left out of the TPM folder.
	"vm.firmware.get": {
		args: z.strictObject({ name: DomainName, uuid: MachineUuid }),
		result: FirmwareShape.extend({
			skipped: z.array(z.string().max(120)).max(64),
		}),
		mode: "stream",
	},
	// The same state to stage on this box (the helper's `vm.firmware.write`, step `stage`): the sizes are in the arguments, the bytes
	// follow the answer, and the line after them says whether they were staged. `commit` and `revert` carry no bytes (`helper.call`).
	"vm.firmware.put": {
		args: FirmwareShape.extend({ name: DomainName, uuid: MachineUuid }),
		result: Nothing,
		mode: "stream",
	},
	"vm.backup.disk": {
		args: z.strictObject({
			name: DomainName,
			target: DiskTarget,
			id: z.string().min(1).max(64),
			quiesce: z.boolean(),
			scratchDir: z.string().min(1).max(500),
		}),
		result: z.strictObject({
			file: z.string().max(600),
			format: z.literal("qcow2"),
			bytes: Bytes,
			quiesced: z.boolean(),
		}),
		mode: "call",
		progress: VmProgressWire,
		timeoutMs: LONG_MS,
	},
	"vm.hardware.update": {
		args: z.strictObject({ name: DomainName, patch: HardwarePatch }),
		result: HardwareResult,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.disk.expand": {
		args: z.strictObject({
			name: DomainName,
			target: DiskTarget,
			newBytes: Bytes,
		}),
		result: Nothing,
		mode: "call",
		timeoutMs: 600_000,
	},
	"vm.disk.add": {
		args: z.strictObject({ name: DomainName, sizeBytes: Bytes, bus: DiskBus }),
		result: z.strictObject({ target: z.string().max(40) }),
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.cdrom.set": {
		args: z.strictObject({
			name: DomainName,
			target: DriveTarget.nullable(),
			image: ImageRef.nullable(),
		}),
		result: Nothing,
		timeoutMs: SHORT_ACTION_MS,
	},
	"vm.safety.support": { args: Name, result: Safety },
	"vm.safety.snapshot": {
		args: z.strictObject({ name: DomainName, id: z.string().min(1).max(64) }),
		result: z.strictObject({
			id: z.string().max(64),
			overlays: z.array(z.string().max(600)).max(32),
			savedXml: Xml,
		}),
		mode: "call",
		timeoutMs: 600_000,
	},
	"vm.safety.revert": {
		args: z.strictObject({
			name: DomainName,
			id: z.string().min(1).max(64),
			savedXml: Xml,
		}),
		result: Nothing,
		mode: "call",
		timeoutMs: 600_000,
	},
	"vm.safety.release": {
		args: z.strictObject({ name: DomainName, id: z.string().min(1).max(64) }),
		result: Nothing,
		mode: "call",
		timeoutMs: LONG_MS,
	},
	"vm.snapshots": { args: Name, result: z.array(Snapshot).max(500) },
	"vm.snapshot.create": {
		args: z.strictObject({
			name: DomainName,
			snapshot: SnapshotName,
			description: z.string().max(2000),
			memory: z.boolean(),
		}),
		result: Snapshot,
		mode: "call",
		timeoutMs: LONG_MS,
	},
	"vm.snapshot.revert": {
		args: z.strictObject({ name: DomainName, snapshot: SnapshotName }),
		result: Nothing,
		mode: "call",
		timeoutMs: LONG_MS,
	},
	"vm.snapshot.delete": {
		args: z.strictObject({ name: DomainName, snapshot: SnapshotName }),
		result: Nothing,
		mode: "call",
		timeoutMs: LONG_MS,
	},
	"vm.stats": {
		args: z.strictObject({}),
		result: z.array(DomainStatsWire).max(2000),
	},
	"vm.address": {
		args: Name,
		result: z
			.strictObject({
				ip: z.string().max(64),
				source: z.enum(["agent", "lease", "arp"]),
			})
			.nullable(),
	},
	"vm.agentinfo": {
		args: Name,
		result: z.array(z.string().max(200)).max(200).nullable(),
	},
	// The screen's RFB socket as bytes both ways (what the console bridge on box 1 hands to a viewer).
	"vm.console": { args: Name, result: Nothing, mode: "stream" },
	// The PNG of the screen follows the answer.
	"vm.screenshot": {
		args: Name,
		result: z.strictObject({ bytes: Bytes }),
		mode: "stream",
	},
	"vm.input": {
		args: z.strictObject({
			name: DomainName,
			events: z.array(InputEvent).max(2000),
		}),
		result: Nothing,
		mode: "call",
		timeoutMs: 600_000,
	},
	"vm.screensize": {
		args: Name,
		result: z.strictObject({ width: count, height: count }),
	},
	"vm.guest.exec": {
		args: z.strictObject({ name: DomainName, request: GuestExecRequest }),
		result: GuestExecResult,
		mode: "call",
		timeoutMs: 900_000,
	},
	"vm.guest.read": {
		args: z.strictObject({
			name: DomainName,
			path: z.string().min(1).max(4096),
			maxBytes: z
				.number()
				.int()
				.min(1)
				.max(16 * 1024 * 1024),
		}),
		result: z.strictObject({ bytes: Bytes }),
		mode: "stream",
	},
	"vm.guest.write": {
		args: z.strictObject({
			name: DomainName,
			path: z.string().min(1).max(4096),
			bytes: z
				.number()
				.int()
				.min(0)
				.max(16 * 1024 * 1024),
			mode: z.number().int().min(0).max(0o7777).optional(),
		}),
		result: Nothing,
		mode: "stream",
	},
} as const satisfies AgentOpTable;

export type VmOp = keyof typeof VM_OPS;
