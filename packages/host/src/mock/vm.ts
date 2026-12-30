import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { open, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	DiskBus,
	type DiskPoolName,
	DiskTarget,
	DomainName,
	DriveTarget,
	type GuestExecRequest,
	type GuestExecResult,
	type HardwareField,
	HardwarePatch,
	type HardwareResult,
	ImageRef,
	type InputEvent,
	IsoName,
	isNasPool,
	isVmDiskPool,
	Machine,
	type MachineDetail,
	MachineName,
	type NasPoolName,
	NeoError,
	NormalisedAbsolutePath,
	type OffReason,
	PoolName,
	type PowerAction,
	type Snapshot,
	SnapshotName,
	type SnapshotSupport,
	slotOfPool,
	VM_DISK_POOLS,
	type VmPoolName,
	vmPoolDir,
	vmVolumeOfRef,
	vmVolumeRef,
} from "@neo/shared";
import {
	keptOnLayer,
	MergeRefused,
	retireOnLayer,
} from "../libvirt/backup-layer.js";
import { type DiscLookHooks, refuseLinkedDiscs } from "../libvirt/disc-look.js";
import { onDataDisks } from "../libvirt/domains.js";
import { freedMemoryAnswer, planFreedMemory } from "../libvirt/freed-memory.js";
import {
	firmwareHoldersOf,
	holdersIn,
	holdingsOf,
} from "../libvirt/holdings.js";
import {
	type FreedMemoryState,
	type ParsedDomain,
	parseDomainXml,
	poolDir,
} from "../libvirt/parse.js";
import { copyOut, imageFiles } from "../libvirt/plain-image.js";
import { qcow2Header } from "../libvirt/qcow2-fixture.js";
import { buildDomainXml } from "../libvirt/xml/build.js";
import type {
	DomainSpec,
	DomainStats,
	HostFacts,
	PoolInfo,
	VmCapabilities,
	VmDriver,
	VmEvent,
	VmKeptDefinitions,
	VmLayerFacts,
	VolumeInfo,
} from "../ports.js";
import { compileInput } from "../real/rfb-input.js";
import {
	FAKE_RFB,
	FAKE_SCREENSHOT,
	type FakeRfbServer,
	startFakeRfb,
} from "./fake-rfb.js";
import {
	SEED_HOST,
	type SeedVolume,
	seedBoxTwoMachines,
	seedIsos,
	seedMachines,
} from "./vm-seed.js";

export interface MockVmOptions {
	clock?: () => number;
	/** Delay of power transitions in ms; 0 (default) applies them at once. */
	transitionMs?: number;
	/** Capacity of the pool filesystem. */
	poolBytes?: number;
	/** Like `NEO_TPM_LIVE_SNAPSHOTS=1`: a running TPM machine may be snapshotted. */
	tpmLiveSnapshots?: boolean;
	/** What the box is like for a move (processor, UEFI, TPM, gateway); the default is a box like the owner's, with an AMD processor. */
	host?: Partial<HostFacts> & { bridges?: string[] };
	/** `box-2`: the machines of the second box of the dev loop (their own names, UUIDs and MACs) instead of the ones of box 1. */
	seed?: "box-2";
	/** Told after every chunk that lands in a volume (what the file holds then): lets a test look at every state a write passes through. */
	onVolumeWrite?: (pool: string, name: string, data: Buffer) => void;
}

type RealPool = VmPoolName | "neo-iso";
/** What a data disk of the mock holds. */
const DATA_DISK_BYTES = 500_000_000_000;

const QCOW2_HEADER_BYTES = 196_608;
/** What the mock finds in a NAS folder: the image files that really lie in that directory (none when it is absent). */
const IMAGE_FILE = /\.(iso|img|qcow2|raw|vmdk|vhdx)$/i;
function nasFiles(
	dir: string,
): { name: string; sizeBytes: number; mtime: number }[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter(
				(e) =>
					(e.isFile() || e.isSymbolicLink()) &&
					IMAGE_FILE.test(e.name) &&
					IsoName.safeParse(e.name).success,
			)
			.map((e) => {
				// a link is listed as the real driver lists it: with no size, as nobody looked at what it points to
				if (e.isSymbolicLink()) return { name: e.name, sizeBytes: 0, mtime: 0 };
				const info = statSync(join(dir, e.name));
				return {
					name: e.name,
					sizeBytes: info.size,
					mtime: Math.floor(info.mtimeMs),
				};
			});
	} catch {
		return [];
	}
}
const TPM_LIVE_REASON =
	"Shut the machine down first: snapshots of a machine with a TPM are taken powered off";
const EXTERNAL_WARNING =
	"External snapshots do not include the UEFI variables or the TPM state.";
const NON_LEAF =
	"Delete the newer snapshots of this branch first, or roll back to another snapshot first";
const BITLOCKER_WARNING =
	"Restoring a snapshot of a machine with BitLocker can ask for the recovery key";

interface Rec {
	detail: MachineDetail;
	snapshots: Snapshot[];
	/** Changes of a running machine that apply at the next start. */
	pending: HardwarePatch;
	knownIp: string | null;
	/** A transition is under way; power calls are refused meanwhile. */
	moving: boolean;
	/** The safety snapshot of auto-update that is in place: the disk volume it protects and its overlay. */
	safety?: { id: string; base: string; overlay: string } | null;
	/** The backup snapshot that is in place: per disk the frozen base volume and the overlay the machine writes into. */
	backup?: {
		id: string;
		disks: {
			target: string;
			pool: VmPoolName;
			base: string;
			overlay: string;
		}[];
	} | null;
	/** The files it has open, by disk, since its definition was changed while it ran. */
	live?: Map<string, string>;
	/** Its memory was saved when it was stopped. */
	savedState?: boolean;
	/** What its definition says of the UEFI variables and the TPM that the builder would not (see `MockVm.setFirmwarePlace`). */
	place?: FirmwarePlace;
	/** Memory the guest frees: what its saved definition says of it, and whether the running machine gives it back. */
	freed: Freed;
}

interface Freed {
	saved: FreedMemoryState;
	live: boolean;
}
const NOT_SAID: Freed = { saved: "unset", live: false };

const BALLOON = /<memballoon model='virtio'[^>]*>/;

/** The built definition with what the machine's own says about freed memory. */
function withBalloon(xml: string, said: FreedMemoryState): string {
	const model = said === "none" ? "none" : "virtio";
	const reports =
		said === "on" || said === "off" ? ` freePageReporting='${said}'` : "";
	const out = xml.replace(BALLOON, `<memballoon model='${model}'${reports}>`);
	return said === "fixed"
		? out.replace(
				"  <features>",
				"  <memoryBacking>\n    <locked/>\n  </memoryBacking>\n  <features>",
			)
		: out;
}

/** Where a definition puts the UEFI variables and the TPM state; what is not set is as neod makes it. */
export interface FirmwarePlace {
	/** The path of the UEFI variables file. */
	nvram?: string;
	/** The template it was made from. */
	template?: string;
	/** The whole `<backend>` element of the TPM. */
	tpm?: string;
}

const NVRAM_EL = /(<nvram\b[^>]*>)([^<]*)(<\/nvram>)/;
const TEMPLATE = /(<nvram\b[^>]*\btemplate=')([^']*)/;
const TPM_BACKEND =
	/(<tpm\b[^>]*>\s*)(<backend\b[^>]*\/>|<backend\b[^>]*>[\s\S]*?<\/backend>)/;

function withPlace(xml: string, place: FirmwarePlace | undefined): string {
	let out = xml;
	if (place?.nvram !== undefined)
		out = out.replace(NVRAM_EL, `$1${place.nvram}$3`);
	if (place?.template !== undefined)
		out = out.replace(TEMPLATE, `$1${place.template}`);
	if (place?.tpm !== undefined)
		out = out.replace(TPM_BACKEND, `$1${place.tpm}`);
	return out;
}

/** What `xml` says of these places, where that is not what the builder writes (`built`). */
function placeOf(xml: string, built: string): FirmwarePlace {
	const differs = (re: RegExp, group: number): string | undefined => {
		const said = re.exec(xml)?.[group];
		return said === re.exec(built)?.[group] ? undefined : said;
	};
	return {
		nvram: differs(NVRAM_EL, 2),
		template: differs(TEMPLATE, 2),
		tpm: differs(TPM_BACKEND, 2),
	};
}

const BACKUP_ID = /^[a-z0-9]{12}$/;
const DRIVE_TARGET = /^[a-z]{2,4}[a-z0-9]*$/;

/** The run id of a safety snapshot: it names a file, so nothing else gets through. */
function safetyId(id: string): string {
	if (!/^[a-z0-9][a-z0-9-]{3,63}$/.test(id))
		throw invalid("The safety snapshot id is not valid");
	return id;
}

const safetyOverlay = (volume: string, id: string): string =>
	`${volume.replace(/\.[^.]*$/, "")}.neo-au-${id}.qcow2`;

interface Vol {
	pool: RealPool;
	name: string;
	capacityBytes: number;
	allocationBytes: number;
	format: "qcow2" | "raw";
	mtime: number;
	/** What `writeVolume` stored; the mock holds no other disk data. */
	data?: Buffer;
}

/** The size the guest sees: what the header says of a qcow2 image that was written into a volume made as raw. */
function guestBytes(v: Vol | undefined, format: string): number {
	if (!v) return 0;
	const { data } = v;
	return format === "qcow2" &&
		v.format === "raw" &&
		data !== undefined &&
		data.length >= 32 &&
		data.readUInt32BE(0) === 0x514649fb
		? Number(data.readBigUInt64BE(24))
		: v.capacityBytes;
}

/** What libvirt would take a volume for by looking at it: the magic of what was written into it, else what it was made as. */
function seenFormat(v: Vol): string {
	const d = v.data;
	if (!d || d.length < 4) return v.format;
	if (d.readUInt32BE(0) === 0x514649fb)
		return d.length >= 8 && d.readUInt32BE(4) === 1 ? "qcow" : "qcow2";
	const magic = d.toString("latin1", 0, 4);
	if (magic === "QED\0") return "qed";
	if (magic === "KDMV") return "vmdk";
	if (magic === "OOOM") return "cow";
	return "raw";
}

/**
 * Like the real driver: the declared format counts, not the look of the content. "libvirt" when the volume looks like what it is
 * said to be, "bytes" for a raw volume that looks like something else, INVALID for a qcow2 one that does not look like qcow2.
 */
function routeOf(v: Vol, declared: "qcow2" | "raw"): "libvirt" | "bytes" {
	if (declared !== "qcow2" && declared !== "raw")
		throw invalid("Unknown disk format");
	if (seenFormat(v) === declared) return "libvirt";
	if (declared === "raw") return "bytes";
	throw invalid(`The disk ${v.name} is not a qcow2 image`);
}

function checkPool(pool: string): void {
	if (!PoolName.safeParse(pool).success)
		throw invalid(`Unknown storage pool: ${pool.slice(0, 40)}`);
}

/** What an external snapshot's overlay file takes before the guest writes (a qcow2 header and tables). */
const OVERLAY_BYTES = 196_608;
/** How much of an uploaded library image the mock keeps: enough for what its head says. */
const KEPT_IMAGE_BYTES = 4 * 1024 * 1024;

const conflict = (message: string) => new NeoError("CONFLICT", message);
const invalid = (message: string) => new NeoError("INVALID", message);
const notFound = (message: string) => new NeoError("NOT_FOUND", message);

function domainName(name: string): string {
	if (!DomainName.safeParse(name).success)
		throw invalid(`invalid machine name: ${JSON.stringify(name.slice(0, 40))}`);
	return name;
}

function volumeName(name: string): string {
	if (!IsoName.safeParse(name).success)
		throw invalid(`invalid volume name: ${JSON.stringify(name.slice(0, 40))}`);
	return name;
}

/** A machine neo makes is named like a MachineName; only existing (foreign) domains may have any DomainName. */
function newMachineName(name: string): string {
	if (!MachineName.safeParse(name).success)
		throw invalid(
			`invalid machine name: ${JSON.stringify(name.slice(0, 40))} (2 to 40 characters: a-z, 0-9 and -, not starting with -)`,
		);
	return name;
}

function snapshotName(name: string): string {
	if (!SnapshotName.safeParse(name).success)
		throw invalid(
			`invalid snapshot name: ${JSON.stringify(name.slice(0, 40))}`,
		);
	return name;
}

function diskTarget(target: string): string {
	if (!DiskTarget.safeParse(target).success)
		throw invalid(
			`invalid disk target: ${JSON.stringify(target.slice(0, 40))}`,
		);
	return target;
}

function driveTarget(target: string): string {
	if (!DriveTarget.safeParse(target).success)
		throw invalid(
			`invalid drive target: ${JSON.stringify(target.slice(0, 40))}`,
		);
	return target;
}

const leftoverDirs = new Set<string>();
/** The mock's socket directories are removed when the process ends (one listener for all drivers). */
function removeAtExit(dir: string): void {
	if (leftoverDirs.size === 0)
		process.once("exit", () => {
			for (const d of leftoverDirs) rmSync(d, { recursive: true, force: true });
		});
	leftoverDirs.add(dir);
}

/** A file on the host that a volume is copied from or to: absolute and normalised, so it can never be read as an option. */
function hostFile(file: string): string {
	if (!NormalisedAbsolutePath.safeParse(file).success || file === "/")
		throw invalid("the file must be an absolute, normalised path");
	return file;
}

const isActive = (d: MachineDetail) =>
	d.state === "running" || d.state === "paused" || d.state === "stopping";

const PENDING_FIELD: Record<string, HardwareField> = {
	vcpus: "vcpus",
	maxMemoryMiB: "maxMemory",
	bootOrder: "bootOrder",
	network: "network",
	keymap: "keymap",
	video: "video",
	secureBoot: "secureBoot",
	clipboard: "clipboard",
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** What a scripted command answers (`mockVm.onExec`); the rest of a `GuestExecResult` is filled in (exit 0, no output). */
export type MockExecResult = Partial<GuestExecResult>;
type MockExecScript = (req: GuestExecRequest) => MockExecResult;

/** The mock driver plus what a test needs to see and script on the guest side (A4). */
export interface MockVm extends VmDriver, VmKeptDefinitions, VmLayerFacts {
	reset(): void;
	/** Every input event sent to the machine so far, in order (as given, text events not split). */
	inputLog(name: string): InputEvent[];
	/**
	 * Scripts the guest's answer to a command. The command line is `path` and the arguments joined by single spaces; a
	 * string pattern must equal it, a RegExp must match it. The latest script that matches wins. A command with no script
	 * exits 127 with a message on stderr.
	 */
	onExec(
		pattern: string | RegExp,
		result: MockExecResult | MockExecScript,
	): void;
	/** Every command run in the guest so far. */
	execLog(name: string): GuestExecRequest[];
	/** The in-memory guest file system of a machine (path to bytes); a test can seed it. */
	guestFiles(name: string): Map<string, Buffer>;
	/** Whether the machine's guest agent answers (default yes while the machine runs). */
	setAgent(name: string, present: boolean): void;
	/** The guest writes `bytes` while a backup snapshot is in place: the overlays grow (and the pool fills). */
	writeToBackupOverlay(name: string, bytes: number): void;
	/** Puts the disk of a machine at a path of the host that neod does not manage; its volume is gone. */
	setDiskPath(name: string, target: string, path: string, data?: Buffer): void;
	/** The files `setDiskPath` put outside neod's folders, by path. Nothing of neod may change one. */
	hostFiles: Map<string, Buffer>;
	/** What the file of a volume holds; a volume that is not there is made (what the helper writes into a pool). */
	putVolume(pool: VmPoolName, name: string, data: Buffer): void;
	/** The machine goes off without anybody turning it off: its start failed, or it crashed. */
	goesOff(name: string, reason: OffReason): void;
	/** What the saved definition of a machine says about memory its guest frees (`ParsedDomain.freedMemory`). */
	setFreedMemory(name: string, said: FreedMemoryState): void;
	/** Gives a machine that is off a saved state, as `libvirt-guests` makes one when the host shuts down. */
	setSavedState(name: string, saved: boolean): void;
	/** Somebody else merges the backup layer of one disk (a `blockcommit` by hand) while the machine is on the layers. */
	mergeBackupTarget(name: string, target: string): void;
	/**
	 * Gives a machine a definition neod would not write: UEFI variables under another name (raw ones, the file of an older name), a
	 * TPM with a folder or a version of its own. Every definition the mock gives out says so, and one that is defined keeps it.
	 */
	setFirmwarePlace(name: string, place: FirmwarePlace): void;
}

/** An in-memory VmDriver seeded from the click dummy. */
export function createMockVm(options: MockVmOptions = {}): MockVm {
	const clock = options.clock ?? Date.now;
	const transitionMs = options.transitionMs ?? 0;
	const poolBytes = options.poolBytes ?? SEED_HOST.poolBytes;
	const tpmLive = options.tpmLiveSnapshots ?? false;
	const hostFacts: HostFacts = {
		cpu: options.host?.cpu ?? {
			vendor: "AMD",
			model: "EPYC-Milan",
			features: ["avx2", "aes", "sse4_2", "svm"],
			models: ["EPYC-Milan", "EPYC", "qemu64"],
		},
		uefi: options.host?.uefi ?? true,
		tpm: options.host?.tpm ?? true,
		gateway:
			options.host && "gateway" in options.host
				? (options.host.gateway ?? null)
				: { address: "192.168.1.1", mac: "02:00:00:00:00:01" },
	};
	const bridges = options.host?.bridges ?? ["br0"];

	const machines = new Map<string, Rec>();
	const volumes = new Map<string, Vol>();
	/** What libvirt would keep with each snapshot (`<domainsnapshot>`), by `<machine>/<snapshot>`. */
	const snapshotXml = new Map<string, string>();
	/** What each snapshot keeps of `Rec.freed`; one of the seed is from before neod set anything about it. */
	const snapshotFreed = new WeakMap<Snapshot, Freed>();
	const listeners = new Set<(e: VmEvent) => void>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let baseUsedBytes = 0;
	/** The folders behind the NAS pools (`neo-nas`, `neo-nas-<hex>`), when the owner set one. */
	const nasPools = new Map<NasPoolName, string>();

	const volKey = (pool: string, name: string) => `${pool}/${name}`;

	// The console: a fake RFB server per running machine, on a unix socket like the one libvirt makes for a real VM.
	const consoles = new Map<string, Promise<FakeRfbServer>>();
	let consoleDir: string | null = null;
	let consoleStarts = 0;
	const closeConsole = (name: string) => {
		const server = consoles.get(name);
		consoles.delete(name);
		void server?.then((s) => s.close()).catch(() => {});
	};
	const closeAllConsoles = () => {
		for (const name of [...consoles.keys()]) closeConsole(name);
	};

	const emit = (name: string, event: string, detail: string) => {
		const e: VmEvent = {
			type: "domain",
			name,
			event,
			detail,
			at: clock(),
		};
		for (const listener of [...listeners]) {
			try {
				listener(e);
			} catch {
				// a failing listener must not stop the others
			}
		}
	};

	const addSeedVolume = (v: SeedVolume) => {
		volumes.set(volKey(v.pool, v.name), {
			pool: v.pool,
			name: v.name,
			capacityBytes: v.capacityBytes,
			allocationBytes: v.allocationBytes,
			format: v.format,
			mtime: v.mtime,
		});
	};

	/** The pools of data disks that were defined, and whether each runs. */
	const dataPools = new Map<DiskPoolName, boolean>();
	const hostFiles = new Map<string, Buffer>();
	const usedOf = (pool: RealPool) => {
		const slot = slotOfPool(pool);
		let used = slot ? 0 : baseUsedBytes;
		for (const v of volumes.values())
			if (slotOfPool(v.pool) === slot) used += v.allocationBytes;
		return used;
	};
	/** A pool that does not run answers nothing. */
	const active = <P extends RealPool>(pool: P): P => {
		const slot = slotOfPool(pool);
		if (slot && !dataPools.get(`neo-${slot}`))
			throw new NeoError(
				"UNAVAILABLE",
				`The storage pool ${pool} is not active`,
			);
		return pool;
	};

	// The guest side (A4): what was typed, what was run, the files, which agents are down.
	const inputLogs = new Map<string, InputEvent[]>();
	const execLogs = new Map<string, GuestExecRequest[]>();
	const guestFs = new Map<string, Map<string, Buffer>>();
	const agentDown = new Set<string>();
	let execScripts: { pattern: string | RegExp; script: MockExecScript }[] = [];
	const filesOf = (name: string): Map<string, Buffer> => {
		let files = guestFs.get(name);
		if (!files) {
			files = new Map();
			guestFs.set(name, files);
		}
		return files;
	};

	const seed = () => {
		inputLogs.clear();
		execLogs.clear();
		guestFs.clear();
		agentDown.clear();
		execScripts = [];
		closeAllConsoles();
		for (const timer of timers) clearTimeout(timer);
		timers.clear();
		machines.clear();
		volumes.clear();
		snapshotXml.clear();
		nasPools.clear();
		dataPools.clear();
		hostFiles.clear();
		const now = clock();
		let seeded = 0;
		for (const m of options.seed === "box-2"
			? seedBoxTwoMachines(now)
			: seedMachines(now)) {
			machines.set(m.detail.name, {
				detail: m.detail,
				snapshots: m.snapshots,
				pending: {},
				knownIp: m.detail.ip,
				moving: false,
				// made before neod set anything about it
				freed: { ...NOT_SAID },
			});
			addSeedVolume(m.volume);
			seeded += m.volume.allocationBytes;
		}
		for (const iso of seedIsos()) {
			addSeedVolume(iso);
			seeded += iso.allocationBytes;
		}
		baseUsedBytes = Math.max(0, SEED_HOST.poolUsedBytes - seeded);
	};
	seed();

	const recOf = (name: string): Rec => {
		domainName(name);
		const r = machines.get(name);
		if (!r) throw notFound(`no machine named ${name}`);
		return r;
	};

	// The strategy of a machine follows its snapshots, else its disks: qcow2 -> internal, raw files -> external (L9).
	const support = (r: Rec): SnapshotSupport => {
		const blocked = r.detail.tpm && !tpmLive;
		const writable = r.detail.disks.filter((disk) => !disk.readonly);
		const kinds = new Set(r.snapshots.map((snapshot) => snapshot.kind));
		const qcow2 = writable.every((disk) => disk.format === "qcow2");
		const files =
			writable.length > 0 && writable.every((disk) => isVmDiskPool(disk.pool));
		const warnings = r.detail.tpm ? [BITLOCKER_WARNING] : [];
		const strategy =
			kinds.has("internal") && kinds.has("external")
				? "none"
				: kinds.has("external")
					? "external"
					: kinds.has("internal") || qcow2
						? "internal"
						: files
							? "external"
							: "none";
		const onSafety = writable.some((disk) => disk.volume?.includes(".neo-au-"));
		if (strategy === "none" || onSafety) {
			const reason = onSafety
				? "Auto-update's safety snapshot of this machine is in place; wait until it is merged before taking a snapshot"
				: "Snapshots need qcow2 disks";
			return {
				strategy: "none" as const,
				offline: { allowed: false, reason },
				live: { allowed: false, reason, includesMemory: true },
				warnings,
			};
		}
		return {
			strategy,
			offline: { allowed: true, reason: null },
			live: {
				allowed: !blocked,
				reason: blocked ? TPM_LIVE_REASON : null,
				includesMemory: true,
				...(strategy === "external" && !blocked
					? { memoryOptional: true }
					: {}),
			},
			warnings:
				strategy === "external" ? [...warnings, EXTERNAL_WARNING] : warnings,
		};
	};

	const writableDisk = (r: Rec) => r.detail.disks.find((d) => !d.readonly);

	/** Whether the machine can have a safety snapshot: the same rules as the libvirt driver. */
	const safetyFacts = (
		r: Rec,
	):
		| { ok: true }
		| {
				ok: false;
				reason: string;
				leftover?: boolean;
				leftoverId?: string;
		  } => {
		const writable = r.detail.disks.filter((d) => !d.readonly);
		const no = (reason: string) => ({ ok: false as const, reason });
		if (r.safety)
			return {
				...no(`${r.detail.name} already has a safety snapshot`),
				leftover: true,
				leftoverId: r.safety.id,
			};
		if (r.snapshots.length > 0)
			return no(
				`${r.detail.name} has snapshots; the safety snapshot needs none`,
			);
		if (writable.length === 0)
			return no(`${r.detail.name} has no disk to protect`);
		if (writable.length > 1)
			return no(
				`${r.detail.name} has several writable disks; the safety snapshot handles one`,
			);
		const disk = writable[0] as MachineDetail["disks"][number];
		if (disk.format !== "qcow2")
			return no(`The disk of ${r.detail.name} is not a qcow2 image`);
		if (!isVmDiskPool(disk.pool) || !disk.volume)
			return no(
				`The disk of ${r.detail.name} is not in neod's machine storage (a NAS share or another place)`,
			);
		return { ok: true };
	};

	/** The run id of a backup snapshot: a job id, because it names a file. */
	const backupId = (id: string): string => {
		if (!BACKUP_ID.test(id)) throw invalid("The backup id is not valid");
		return id;
	};

	/** Whether the machine can have a backup snapshot of `targets`: the same rules as the libvirt driver. */
	const backupFacts = (
		r: Rec,
		targets: string[],
	): { ok: true } | { ok: false; reason: string; leftoverId?: string } => {
		const name = r.detail.name;
		if (targets.length === 0)
			throw invalid("A backup snapshot needs at least one disk");
		for (const target of targets) {
			if (!DRIVE_TARGET.test(target))
				throw invalid(`Invalid disk name: ${target.slice(0, 40)}`);
			diskFor(r, target);
		}
		if (new Set(targets).size !== targets.length)
			throw invalid("A disk is listed twice");
		const no = (reason: string, leftoverId?: string) => ({
			ok: false as const,
			reason,
			...(leftoverId ? { leftoverId } : {}),
		});
		if (r.backup)
			return no(
				"a backup's working layer of an earlier run is still in place; neod merges it",
				r.backup.id,
			);
		if (r.safety) return no("an auto-update safety snapshot is in place");
		if (r.detail.state === "paused") return no(`${name} is paused`);
		if (r.detail.state !== "running") return no(`${name} is not running`);
		if (r.snapshots.length > 0)
			return no(
				`${name} has snapshots of its own; this backup copies the whole disk the old way`,
			);
		for (const target of targets) {
			const disk = diskFor(r, target);
			if (disk.readonly)
				return no(`The disk ${target} of ${name} is read-only`);
			if (disk.format !== "qcow2")
				return no(`The disk ${target} of ${name} is not a qcow2 image`);
			if (!isVmDiskPool(disk.pool) || !disk.volume)
				return no(
					`The disk ${target} of ${name} is not in neod's machine storage (a NAS share or another place)`,
				);
		}
		return { ok: true };
	};

	const view = (r: Rec): MachineDetail => {
		const d = structuredClone(r.detail);
		const writable = d.disks.filter((disk) => !disk.readonly);
		d.diskCapacityBytes = writable.reduce((sum, x) => sum + x.capacityBytes, 0);
		const dataDiskBytes = onDataDisks(writable);
		if (dataDiskBytes > 0) d.dataDiskBytes = dataDiskBytes;
		else delete d.dataDiskBytes;
		d.diskAllocationBytes = writable.reduce(
			(sum, x) => sum + x.allocationBytes,
			0,
		);
		d.pendingRestart = Object.keys(r.pending)
			// A clipboard setting equal to what the machine runs with waits for nothing.
			.filter(
				(key) =>
					key !== "clipboard" || r.pending.clipboard !== r.detail.clipboard,
			)
			.map((key) => PENDING_FIELD[key])
			.filter((f): f is HardwareField => f !== undefined);
		// `detail.clipboard` is what the running machine has; the saved setting is what the view shows.
		d.clipboard = r.pending.clipboard ?? r.detail.clipboard;
		const next = r.freed.saved === "on";
		const resumes = !isActive(d) && r.savedState === true;
		d.freedMemory = {
			now: isActive(d) || resumes ? r.freed.live : next,
			next,
			...(resumes ? { resumes } : {}),
		};
		d.snapshots = support(r);
		d.snapshotCount = r.snapshots.length;
		return d;
	};

	const summary = (r: Rec): Machine => Machine.parse(view(r));

	const setStopped = (r: Rec) => {
		const d = r.detail;
		closeConsole(d.name);
		applyPending(r);
		d.state = "stopped";
		d.pausedReason = null;
		d.ip = null;
		d.ipSource = null;
		d.startedAt = null;
		d.stoppedAt = clock();
		delete r.live;
		d.cpuPercent = null;
		d.memoryUsedMiB = null;
		r.moving = false;
	};

	const setRunning = (r: Rec) => {
		const d = r.detail;
		d.state = "running";
		d.pausedReason = null;
		delete d.offReason;
		delete r.live;
		r.freed.live = r.freed.saved === "on";
		d.startedAt = clock();
		d.stoppedAt = null;
		d.cpuPercent = 1;
		d.memoryUsedMiB = Math.round(d.memoryMiB / 4);
		d.ip = r.knownIp;
		d.ipSource = r.knownIp ? "agent" : null;
		r.moving = false;
	};

	const applyPending = (r: Rec) => {
		const d = r.detail;
		const p = r.pending;
		if (p.vcpus !== undefined) d.vcpus = p.vcpus;
		if (p.maxMemoryMiB !== undefined) d.maxMemoryMiB = p.maxMemoryMiB;
		if (p.bootOrder !== undefined) d.bootOrder = [...p.bootOrder];
		if (p.keymap !== undefined) d.keymap = p.keymap;
		if (p.video !== undefined) d.video = p.video;
		if (p.clipboard !== undefined) d.clipboard = p.clipboard;
		if (p.network) applyNetwork(r, p.network);
		if (p.secureBoot) applySecureBoot(r, p.secureBoot.enabled);
		r.pending = {};
	};

	const applyNetwork = (
		r: Rec,
		network: NonNullable<HardwarePatch["network"]>,
	) => {
		const nic = r.detail.nics.find((n) => n.mac === network.mac);
		if (!nic) throw notFound(`no network card with the address ${network.mac}`);
		nic.source =
			network.source.kind === "bridge"
				? { kind: "bridge", bridge: network.source.bridge }
				: { kind: "nat" };
	};

	const applySecureBoot = (r: Rec, enabled: boolean) => {
		r.detail.firmware = enabled ? "uefi-secure" : "uefi";
	};

	/** Runs the rest of a transition after `transitionMs`, unless `reset()` comes first. */
	const later = (fn: () => void) => {
		if (transitionMs <= 0) {
			fn();
			return;
		}
		const timer = setTimeout(() => {
			timers.delete(timer);
			fn();
		}, transitionMs);
		timers.add(timer);
	};

	const adrift = async () => {
		if (transitionMs > 0) await sleep(transitionMs);
	};

	// The files an external snapshot leaves in the pool of each disk, named like the real driver names them: an overlay per writable disk
	// (`<disk>.<snapshot>.qcow2`) and the memory file (`<machine>.<snapshot>.mem`).
	const externalFiles = (
		r: Rec,
		snapshot: string,
		memory: boolean,
	): { pool: VmPoolName; name: string }[] => {
		const overlays = r.detail.disks.flatMap((disk) =>
			!disk.readonly && isVmDiskPool(disk.pool) && disk.volume
				? [
						{
							pool: disk.pool,
							name: `${disk.volume.replace(/\.[^.]*$/, "")}.${snapshot}.qcow2`,
						},
					]
				: [],
		);
		return [
			...overlays,
			...(memory
				? [
						{
							pool: overlays[0]?.pool ?? ("neo-vms" as const),
							name: `${r.detail.name}.${snapshot}.mem`,
						},
					]
				: []),
		];
	};

	const usedByMachine = (pool: string, name: string): string | null => {
		for (const r of machines.values()) {
			for (const disk of r.detail.disks) {
				if (disk.pool === pool && disk.volume === name) return r.detail.name;
			}
			for (const cd of r.detail.cdroms) {
				if (cd.image?.pool === pool && cd.image.volume === name)
					return r.detail.name;
			}
		}
		return null;
	};

	const volumeOf = (pool: PoolName, name: string): Vol => {
		if (isNasPool(pool)) throw notFound(`the pool ${pool} has no such volume`);
		volumeName(name);
		active(pool);
		const v = volumes.get(volKey(pool, name));
		if (!v) throw notFound(`no volume ${name} in ${pool}`);
		return v;
	};

	const realPool = (pool: PoolName): RealPool => {
		if (isNasPool(pool)) throw notFound(`the pool ${pool} does not exist`);
		return active(pool);
	};

	const sizeOf = (pool: RealPool) =>
		slotOfPool(pool) ? DATA_DISK_BYTES : poolBytes;
	const available = (pool: RealPool) =>
		Math.max(0, sizeOf(pool) - usedOf(pool));

	const diskFor = (r: Rec, target: string) => {
		const disk = r.detail.disks.find((x) => x.target === target);
		if (!disk) throw notFound(`${r.detail.name} has no disk ${target}`);
		return disk;
	};

	const imageDir = (pool: ImageRef["pool"]): string =>
		(isNasPool(pool) ? nasPools.get(pool) : undefined) ?? poolDir("neo-iso");
	const checkImage = (image: ImageRef) => {
		const parsed = ImageRef.safeParse(image);
		if (!parsed.success) throw invalid("invalid image reference");
		if (isNasPool(parsed.data.pool)) {
			const dir = nasPools.get(parsed.data.pool);
			if (
				dir === undefined ||
				!nasFiles(dir).some((i) => i.name === parsed.data.volume)
			)
				throw notFound(`no image ${parsed.data.volume} in ${parsed.data.pool}`);
			return parsed.data;
		}
		if (!volumes.has(volKey(parsed.data.pool, parsed.data.volume)))
			throw notFound(`no image ${parsed.data.volume} in ${parsed.data.pool}`);
		return parsed.data;
	};

	let discHooks: DiscLookHooks = {};
	/** As the real driver: no machine gets a disc that is a link. */
	const lookAtImage = async (image: ImageRef): Promise<void> => {
		if (isNasPool(image.pool))
			await imageFiles.look(imageDir(image.pool), image.volume);
	};

	const nextFree = (r: Rec, prefix: string): string => {
		const taken = new Set([
			...r.detail.disks.map((x) => x.target),
			...r.detail.cdroms.map((x) => x.target),
		]);
		for (let i = 0; i < 26; i++) {
			const target = `${prefix}${String.fromCharCode(97 + i)}`;
			if (!taken.has(target)) return target;
		}
		throw conflict("no free drive letter");
	};

	const snapshotState = (d: MachineDetail): Snapshot["state"] =>
		d.state === "running"
			? "running"
			: d.state === "paused"
				? "paused"
				: "shutoff";

	/** A running machine, else CONFLICT (input and the guest agent need one). */
	const runningRec = (name: string): Rec => {
		const r = recOf(name);
		if (r.detail.state !== "running") throw conflict(`${name} is not running`);
		return r;
	};
	const agentRec = (name: string): Rec => {
		const r = runningRec(name);
		if (agentDown.has(name))
			throw new NeoError(
				"UNAVAILABLE",
				"The guest agent is not running in this machine (is qemu-guest-agent installed and started?); use the screen instead",
			);
		return r;
	};
	const guestPath = (path: string) => {
		if (path === "" || path.length > 4096 || path.includes("\0"))
			throw invalid("The path must be 1 to 4096 characters without NUL");
	};

	/** The definition of a machine; a disk outside the pools, which the builder does not write, gets its path. */
	const xmlOf = (r: Rec): string => {
		let xml = buildDomainXml(specOfDetail(r.detail));
		for (const disk of r.detail.disks)
			if (!isVmDiskPool(disk.pool) && disk.path)
				xml = xml.replace(
					`'${vmPoolDir("neo-vms")}/${outside(disk.target)}'`,
					`'${disk.path}'`,
				);
		return withPlace(withBalloon(xml, r.freed.saved), r.place);
	};

	const api: MockVm = {
		reset: seed,

		setFirmwarePlace(name, place) {
			const r = recOf(name);
			r.place = { ...r.place, ...place };
		},

		inputLog: (name) => [...(inputLogs.get(name) ?? [])],
		execLog: (name) => [...(execLogs.get(name) ?? [])],
		guestFiles: (name) => filesOf(name),
		setAgent(name, present) {
			if (present) agentDown.delete(name);
			else agentDown.add(name);
		},
		hostFiles,
		goesOff(name, reason) {
			const r = recOf(name);
			setStopped(r);
			r.detail.offReason = reason;
			emit(
				name,
				"lifecycle",
				reason === "crashed" ? "Stopped Crashed" : "Stopped Failed",
			);
		},
		setDiskPath(name, target, path, data) {
			const disk = diskFor(recOf(name), target);
			if (disk.pool && disk.volume)
				volumes.delete(volKey(disk.pool, disk.volume));
			hostFiles.set(
				path,
				data ?? qcow2Header({ sizeBytes: disk.capacityBytes }),
			);
			disk.pool = null;
			disk.volume = null;
			disk.path = path;
		},
		putVolume(pool, name, data) {
			const there = volumes.get(volKey(active(pool), volumeName(name)));
			volumes.set(volKey(pool, name), {
				pool,
				name,
				capacityBytes: there?.capacityBytes ?? data.length,
				allocationBytes: there?.allocationBytes ?? data.length,
				format: there?.format ?? "raw",
				mtime: clock(),
				data,
			});
		},
		setFreedMemory(name, said) {
			recOf(name).freed.saved = said;
		},
		setSavedState(name, saved) {
			recOf(name).savedState = saved;
		},
		writeToBackupOverlay(name, bytes) {
			const r = recOf(name);
			const layers = r.backup?.disks ?? [];
			for (const layer of layers) {
				const v = volumes.get(volKey(layer.pool, layer.overlay));
				if (v) v.allocationBytes += Math.floor(bytes / layers.length);
			}
		},
		mergeBackupTarget(name, target) {
			const r = recOf(name);
			const layer = r.backup?.disks.find((d) => d.target === target);
			const disk = r.detail.disks.find((d) => d.target === target);
			if (!r.backup || !layer || !disk) return;
			disk.volume = layer.base;
			disk.path = `${vmPoolDir(layer.pool)}/${layer.base}`;
			volumes.delete(volKey(layer.pool, layer.overlay));
			r.backup.disks = r.backup.disks.filter((d) => d !== layer);
		},
		onExec(pattern, result) {
			execScripts.push({
				pattern,
				script: typeof result === "function" ? result : () => result,
			});
		},

		async input(name, events, opts) {
			const r = runningRec(name);
			if (opts?.signal?.aborted)
				throw opts.signal.reason ?? new Error("aborted");
			// The same checks as the real driver: a character the keymap cannot type is refused before anything is sent.
			// A machine with no keymap is typed for as en-us, like QEMU (the real driver does the same).
			compileInput(events, r.detail.keymap ?? "en-us");
			const log = inputLogs.get(name) ?? [];
			log.push(...events);
			inputLogs.set(name, log);
		},

		async screenSize(name) {
			runningRec(name);
			return { width: FAKE_RFB.width, height: FAKE_RFB.height };
		},

		async guestExec(name, req) {
			agentRec(name);
			guestPath(req.path);
			const log = execLogs.get(name) ?? [];
			log.push(req);
			execLogs.set(name, log);
			const line = [req.path, ...req.args].join(" ");
			const hit = [...execScripts]
				.reverse()
				.find((s) =>
					typeof s.pattern === "string"
						? s.pattern === line
						: s.pattern.test(line),
				);
			const answer: MockExecResult = hit
				? hit.script(req)
				: { exitCode: 127, stderr: `mock guest: no script for "${line}"\n` };
			const cap = (text: string) => {
				const bytes = Buffer.from(text, "utf8");
				return bytes.length <= req.maxOutputBytes
					? { text, cut: false }
					: {
							text: bytes.subarray(0, req.maxOutputBytes).toString("utf8"),
							cut: true,
						};
			};
			const out = cap(answer.stdout ?? "");
			const err = cap(answer.stderr ?? "");
			return {
				exitCode: answer.exitCode ?? 0,
				stdout: out.text,
				stderr: err.text,
				truncated: (answer.truncated ?? false) || out.cut || err.cut,
			};
		},

		async guestFileRead(name, path, maxBytes) {
			agentRec(name);
			guestPath(path);
			const data = filesOf(name).get(path);
			if (!data) throw notFound(`No such file or directory: ${path}`);
			if (data.length > maxBytes)
				throw invalid(
					`The file is larger than ${maxBytes} bytes; read a part of it with a command (head, tail, sed)`,
				);
			return Buffer.from(data);
		},

		async guestFileWrite(name, path, data, mode) {
			agentRec(name);
			guestPath(path);
			if (data.length > 16 * 1024 * 1024)
				throw invalid(
					"A file written through the guest agent is at most 16777216 bytes",
				);
			if (
				mode !== undefined &&
				(!Number.isInteger(mode) || mode < 0 || mode > 0o7777)
			)
				throw invalid("The mode must be between 0 and 0o7777");
			filesOf(name).set(path, Buffer.from(data));
		},

		async capabilities(): Promise<VmCapabilities> {
			return {
				arch: "x86_64",
				accel: "kvm",
				libvirtVersion: "11.3.0",
				qemuVersion: "10.0.0",
				hostThreads: SEED_HOST.threads,
				hostMemoryMiB: SEED_HOST.memoryMiB,
				bridges,
				natAvailable: true,
				presets: ["linux", "windows11", "other"],
				secureBoot: true,
				tpmLiveSnapshots: tpmLive,
				host: hostFacts,
			};
		},

		async list() {
			return [...machines.values()].map(summary);
		},

		async get(name) {
			domainName(name);
			const r = machines.get(name);
			return r ? view(r) : null;
		},

		onDiscLook(hooks) {
			discHooks = hooks;
		},

		async power(name, action: PowerAction) {
			const r = recOf(name);
			const d = r.detail;
			if (r.moving)
				throw conflict("The machine is busy with another operation; try again");
			switch (action) {
				case "start": {
					if (d.state !== "stopped" && d.state !== "crashed")
						throw conflict(`${name} is already running`);
					for (const disk of d.disks)
						if (slotOfPool(disk.pool) && !dataPools.get(disk.pool as never))
							throw new NeoError(
								"INTERNAL",
								`Cannot access storage file '${disk.path}': No such file or directory`,
							);
					await refuseLinkedDiscs({
						machine: name,
						discs: async () => d.cdroms.map((cd) => cd.image),
						look: lookAtImage,
						hooks: discHooks,
					});
					const resumed = r.savedState ? r.freed.live : null;
					r.savedState = false;
					await adrift();
					setRunning(r);
					// it goes on with what it was saved with
					if (resumed !== null) r.freed.live = resumed;
					emit(name, "lifecycle", "Started Booted");
					return;
				}
				case "shutdown": {
					if (d.state !== "running") throw conflict(`${name} is not running`);
					if (transitionMs <= 0) {
						setStopped(r);
						emit(name, "lifecycle", "Stopped Shutdown");
						return;
					}
					d.state = "stopping";
					r.moving = true;
					later(() => {
						setStopped(r);
						emit(name, "lifecycle", "Stopped Shutdown");
					});
					return;
				}
				case "forceOff": {
					if (d.state === "stopped") throw conflict(`${name} is not running`);
					await adrift();
					setStopped(r);
					emit(name, "lifecycle", "Stopped Destroyed");
					return;
				}
				case "reboot": {
					if (d.state !== "running") throw conflict(`${name} is not running`);
					if (transitionMs <= 0) {
						d.startedAt = clock();
						emit(name, "reboot", "");
						return;
					}
					d.state = "stopping";
					r.moving = true;
					later(() => {
						setRunning(r);
						emit(name, "reboot", "");
					});
					return;
				}
				case "pause": {
					if (d.state !== "running") throw conflict(`${name} is not running`);
					await adrift();
					d.state = "paused";
					d.pausedReason = "user";
					d.cpuPercent = null;
					emit(name, "lifecycle", "Suspended Paused");
					return;
				}
				case "resume": {
					if (d.state !== "paused") throw conflict(`${name} is not paused`);
					await adrift();
					d.state = "running";
					d.pausedReason = null;
					d.cpuPercent = 1;
					emit(name, "lifecycle", "Resumed Unpaused");
					return;
				}
			}
		},

		watch(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},

		async define(spec: DomainSpec) {
			newMachineName(spec.name);
			for (const disk of spec.disks) {
				diskTarget(disk.target);
				volumeName(disk.volume);
			}
			for (const cd of spec.cdroms) {
				driveTarget(cd.target);
				if (cd.image) await lookAtImage(checkImage(cd.image));
			}
			if (machines.has(spec.name))
				throw conflict(`a machine named ${spec.name} already exists`);
			const firmware =
				spec.firmware.kind === "bios"
					? "bios"
					: spec.firmware.secureBoot
						? "uefi-secure"
						: "uefi";
			const disks = spec.disks.map((disk) => {
				const v = volumes.get(volKey(disk.pool, disk.volume));
				return {
					target: disk.target,
					bus: disk.bus,
					pool: disk.pool,
					volume: disk.volume,
					path: `${vmPoolDir(disk.pool)}/${disk.volume}`,
					format: disk.format,
					capacityBytes: guestBytes(v, disk.format),
					allocationBytes: v?.allocationBytes ?? 0,
					readonly: false,
				};
			});
			const detail: MachineDetail = {
				id: spec.uuid,
				name: spec.name,
				title: spec.title,
				managed: true,
				preset: spec.preset,
				os: {
					family:
						spec.preset === "windows11"
							? "windows"
							: spec.preset === "linux"
								? "linux"
								: "other",
					label:
						spec.preset === "windows11"
							? "Windows 11"
							: spec.preset === "linux"
								? "Linux"
								: "Other",
				},
				state: "stopped",
				pausedReason: null,
				busy: null,
				vcpus: spec.vcpus,
				memoryMiB: spec.memoryMiB,
				maxMemoryMiB: spec.maxMemoryMiB,
				diskCapacityBytes: 0,
				diskAllocationBytes: 0,
				ip: null,
				ipSource: null,
				autostart: false,
				firmware,
				tpm: spec.tpm,
				startedAt: null,
				stoppedAt: null,
				cpuPercent: null,
				memoryUsedMiB: null,
				box: "local",
				offline: false,
				arch: spec.arch,
				machineType: spec.arch === "x86_64" ? "q35" : "virt",
				cpuModel: spec.accel === "kvm" ? "host-passthrough" : "max",
				disks,
				cdroms: spec.cdroms.map((cd) => ({
					target: cd.target,
					bus: "sata",
					image: cd.image,
					path: cd.image
						? `${imageDir(cd.image.pool)}/${cd.image.volume}`
						: null,
				})),
				nics: spec.nics.map((nic) => ({
					mac: nic.mac,
					model: nic.model,
					source:
						nic.source.kind === "bridge"
							? { kind: "bridge" as const, bridge: nic.source.bridge }
							: { kind: "nat" as const },
					hostDevice: null,
				})),
				keymap: spec.keymap,
				video: spec.video,
				clipboard: spec.clipboard,
				bootOrder: [...spec.bootOrder],
				pendingRestart: [],
				snapshotCount: 0,
				snapshots: {
					strategy: "internal",
					offline: { allowed: true, reason: null },
					live: { allowed: true, reason: null, includesMemory: true },
					warnings: [],
				},
			};
			machines.set(spec.name, {
				detail,
				snapshots: [],
				pending: {},
				knownIp: null,
				moving: false,
				freed: { saved: "on", live: false },
			});
			emit(spec.name, "lifecycle", "Defined Added");
		},

		async deleteMachine(name, opts) {
			const r = recOf(name);
			// like the real driver: a machine that runs is forced off, unless the caller says that it must be off
			if (opts.onlyOff && r.detail.state !== "stopped")
				throw conflict(`${name} is not switched off, so it is not deleted`);
			if (!opts.deleteDisks && r.backup) throw conflict(keptOnLayer(name));
			machines.delete(name);
			if (opts.deleteDisks) {
				// like the real driver, which follows the backing chain: the bases behind a backup layer go too
				for (const layer of r.backup?.disks ?? []) {
					volumes.delete(volKey(layer.pool, layer.base));
					volumes.delete(volKey(layer.pool, layer.overlay));
				}
				for (const s of r.snapshots)
					if (s.kind === "external")
						for (const file of externalFiles(r, s.name, s.includesMemory))
							volumes.delete(volKey(file.pool, file.name));
				for (const disk of r.detail.disks) {
					if (
						disk.pool &&
						disk.volume &&
						!usedByMachine(disk.pool, disk.volume)
					)
						volumes.delete(volKey(disk.pool, disk.volume));
				}
			}
			emit(name, "lifecycle", "Undefined Removed");
		},

		async materializeNvram(name) {
			const r = recOf(name);
			if (r.detail.state !== "stopped" && r.detail.state !== "crashed")
				throw conflict("Shut the machine down first");
		},

		async returnFreedMemory(name) {
			const r = recOf(name);
			const xml = xmlOf(r);
			const plan = planFreedMemory(xml, null, await api.capabilities());
			if (plan.outcome !== "add") return freedMemoryAnswer(name, plan);
			r.freed.saved = "on";
			emit(name, "lifecycle", "Defined Updated");
			return { outcome: "added", reason: null };
		},

		async setTitle(name, title) {
			const r = recOf(name);
			if (title !== null && (title.length === 0 || title.length > 60))
				throw invalid("a title is 1 to 60 characters");
			if (title !== null && /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title))
				throw invalid("a title must not contain control characters");
			r.detail.title = title;
			emit(name, "lifecycle", "Defined Updated");
		},

		async pools(): Promise<PoolInfo[]> {
			const infos: PoolInfo[] = (
				["neo-vms", "neo-iso", ...dataPools.keys()] as RealPool[]
			).map((name) => {
				const active = dataPools.get(name as DiskPoolName) ?? true;
				return {
					name,
					path: poolDir(name),
					active,
					capacityBytes: active ? sizeOf(name) : 0,
					allocationBytes: active ? usedOf(name) : 0,
					availableBytes: active ? available(name) : 0,
				};
			});
			for (const [name, path] of nasPools)
				infos.push({
					name,
					path,
					active: true,
					capacityBytes: 4 * 2 ** 40,
					allocationBytes: 2 * 2 ** 40,
					availableBytes: 2 * 2 ** 40,
				});
			return infos;
		},

		async setNasPools(dirs): Promise<void> {
			const next = new Map<NasPoolName, string>();
			for (const { pool, path } of dirs) {
				if (!isNasPool(pool)) throw invalid(`Not a NAS pool: ${pool}`);
				if (!NormalisedAbsolutePath.safeParse(path).success)
					throw invalid("The NAS path must be an absolute, normalised path");
				if (next.has(pool)) throw invalid(`${pool} is listed twice`);
				next.set(pool, path);
			}
			nasPools.clear();
			for (const [pool, path] of next) nasPools.set(pool, path);
		},

		async setDiskPool(pool, on) {
			if (!slotOfPool(pool))
				throw invalid(`Not the pool of a data disk: ${pool}`);
			if (on || dataPools.has(pool)) dataPools.set(pool, on);
		},

		diskFacts: async (name, target) => {
			const r = recOf(name);
			const disk = diskFor(r, diskTarget(target));
			return {
				uuid: r.detail.id,
				running: r.detail.state !== "stopped",
				path: disk.path,
				livePath:
					r.detail.state === "stopped"
						? null
						: (r.live?.get(disk.target) ?? disk.path),
				sourceParts: [],
				type: "file",
				format: disk.format,
				readonly: disk.readonly,
				shareable: false,
				savedState: r.savedState === true,
				snapshots: r.snapshots.length,
				others: [...machines.values()]
					.filter(
						(o) => o !== r && o.detail.disks.some((d) => d.path === disk.path),
					)
					.map((o) => o.detail.name),
			};
		},

		async volumes(pool): Promise<VolumeInfo[]> {
			if (isNasPool(pool)) {
				const dir = nasPools.get(pool);
				if (dir === undefined)
					throw notFound(`the pool ${pool} does not exist`);
				return nasFiles(dir).map((i) => ({
					name: i.name,
					path: `${dir}/${i.name}`,
					format: "raw",
					capacityBytes: i.sizeBytes,
					allocationBytes: i.sizeBytes,
					mtime: i.mtime,
				}));
			}
			const p = realPool(pool);
			return [...volumes.values()]
				.filter((v) => v.pool === p)
				.map((v) => ({
					name: v.name,
					path: `${poolDir(p)}/${v.name}`,
					format: v.format,
					capacityBytes: v.capacityBytes,
					allocationBytes: v.allocationBytes,
					mtime: v.mtime,
				}));
		},

		async createVolume(pool, name, capacityBytes, format, opts) {
			const p = realPool(pool);
			volumeName(name);
			if (!Number.isInteger(capacityBytes) || capacityBytes <= 0)
				throw invalid("the capacity must be a positive whole number of bytes");
			if (volumes.has(volKey(p, name)))
				throw conflict(`a volume named ${name} already exists in ${p}`);
			const allocationBytes =
				format === "raw"
					? opts?.sparse
						? 0
						: capacityBytes
					: Math.min(capacityBytes, QCOW2_HEADER_BYTES);
			if (allocationBytes > available(p))
				throw conflict("There is not enough free space in the pool");
			volumes.set(volKey(p, name), {
				pool: p,
				name,
				capacityBytes,
				allocationBytes,
				format,
				mtime: clock(),
			});
		},

		async deleteVolume(pool, name) {
			const v = volumeOf(pool, name);
			const user = usedByMachine(v.pool, v.name);
			if (user) throw conflict(`${name} is in use by ${user}`);
			volumes.delete(volKey(v.pool, v.name));
		},

		async resizeVolume(pool, name, capacityBytes, format) {
			const v = volumeOf(pool, name);
			if (routeOf(v, format) === "bytes") {
				// grown as bytes: the file gets longer, what is in it stays
				const fileBytes = v.capacityBytes;
				if (!Number.isInteger(capacityBytes) || capacityBytes <= fileBytes)
					throw invalid(
						`the new capacity must be larger than the current ${fileBytes} bytes`,
					);
				v.capacityBytes = capacityBytes;
				v.mtime = clock();
				return;
			}
			if (!Number.isInteger(capacityBytes) || capacityBytes <= v.capacityBytes)
				throw invalid(
					`the new capacity must be larger than the current ${v.capacityBytes} bytes`,
				);
			if (
				v.format === "raw" &&
				capacityBytes - v.capacityBytes > available(v.pool)
			)
				throw conflict("There is not enough free space in the pool");
			v.capacityBytes = capacityBytes;
			if (v.format === "raw") v.allocationBytes = capacityBytes;
			for (const r of machines.values()) {
				for (const disk of r.detail.disks) {
					if (disk.pool === v.pool && disk.volume === v.name)
						disk.capacityBytes = capacityBytes;
				}
			}
		},

		async cloneVolume(pool, from, to, format) {
			const src = volumeOf(pool, from);
			volumeName(to);
			const route = routeOf(src, format);
			if (volumes.has(volKey(src.pool, to)))
				throw conflict(`a volume named ${to} already exists in ${pool}`);
			if (src.allocationBytes > available(src.pool))
				throw conflict("There is not enough free space in the pool");
			volumes.set(volKey(src.pool, to), {
				...src,
				// a copy as bytes is a raw volume
				...(route === "bytes" ? { format: "raw" as const } : {}),
				name: to,
				mtime: clock(),
			});
		},

		async convertVolume(from, to) {
			const src = volumeOf(from.pool, from.volume);
			const pool = realPool(to.pool);
			volumeName(to.volume);
			if (routeOf(src, from.format) === "bytes" && to.format !== "raw")
				throw invalid(
					`The disk ${from.volume} cannot be converted to qcow2 here: its first bytes look like another image format`,
				);
			if (volumes.has(volKey(pool, to.volume)))
				throw conflict(`a volume named ${to.volume} already exists in ${pool}`);
			volumes.set(volKey(pool, to.volume), {
				pool,
				name: to.volume,
				capacityBytes: src.capacityBytes,
				allocationBytes:
					to.format === "raw" ? src.capacityBytes : src.allocationBytes,
				format: to.format,
				mtime: clock(),
			});
		},

		async uploadVolume(pool, name, file) {
			hostFile(file);
			const v = volumeOf(pool, name);
			const info = await stat(file).catch(() => null);
			if (!info?.isFile()) throw notFound(`no file ${file}`);
			if (info.size > v.capacityBytes)
				throw invalid("the file is larger than the volume");
			// Of an image of the library the start is kept, so that a machine can be made from what was put there; the mock holds no data
			// of the disks that are uploaded.
			if (v.pool === "neo-iso") {
				const handle = await open(file, "r");
				try {
					const head = Buffer.alloc(Math.min(info.size, KEPT_IMAGE_BYTES));
					const { bytesRead } = await handle.read(head, 0, head.length, 0);
					v.data = head.subarray(0, bytesRead);
				} finally {
					await handle.close();
				}
			}
			v.mtime = clock();
		},

		async downloadVolume(pool, name, file) {
			hostFile(file);
			if (isNasPool(pool)) {
				const { handle } = await imageFiles.open(imageDir(pool), name);
				try {
					await copyOut(handle, file);
				} finally {
					await handle.close();
				}
				return;
			}
			// What a qcow2 volume holds: the bytes written to it or a header's worth, as `readVolume` gives it (a disk file is never
			// empty on a real host). The mock holds no data of a raw volume: its file is empty.
			const v = volumeOf(pool, name);
			await writeFile(
				file,
				v.data ??
					(v.format === "qcow2"
						? qcow2Header({ sizeBytes: v.capacityBytes })
						: ""),
			);
			// a raw volume is as long as its capacity: what was kept of it, then zeros
			if (v.data && v.format === "raw") await truncate(file, v.capacityBytes);
		},

		async readVolume(pool, name, opts) {
			checkPool(pool);
			opts?.signal?.throwIfAborted();
			// an image of a NAS pool is the file in its folder
			if (isNasPool(pool)) {
				const dir = nasPools.get(pool);
				const file =
					dir === undefined
						? undefined
						: nasFiles(dir).find((i) => i.name === name);
				if (dir === undefined || !file)
					throw notFound(`no volume ${name} in ${pool}`);
				const { handle, bytes } = await imageFiles.open(dir, file.name);
				const stream = handle.createReadStream({
					start: 0,
					signal: opts?.signal,
				});
				stream.on("error", () => {});
				return { bytes, stream };
			}
			const v = volumeOf(pool, name);
			// What the file holds: a raw volume is its capacity long (what was written first, zeros after it); a qcow2 volume is the
			// bytes written to it, or a header's worth.
			const bytes =
				v.format === "raw"
					? v.capacityBytes
					: (v.data?.length ?? Math.min(v.capacityBytes, QCOW2_HEADER_BYTES));
			// a qcow2 volume that nobody wrote into starts with the header libvirt made for it
			const data =
				v.data ??
				(v.format === "qcow2"
					? qcow2Header({ sizeBytes: v.capacityBytes })
					: undefined);
			const chunk = 1024 * 1024;
			async function* chunks(): AsyncGenerator<Buffer> {
				for (let at = 0; at < bytes; at += chunk) {
					const end = Math.min(bytes, at + chunk);
					const out = Buffer.alloc(end - at);
					if (data && at < data.length)
						data.copy(out, 0, at, Math.min(end, data.length));
					yield out;
				}
			}
			const stream = Readable.from(chunks(), { objectMode: false });
			// a signal that fires after the reader has gone is not an error nobody can handle
			stream.on("error", () => {});
			const stop = () => stream.destroy(opts?.signal?.reason);
			opts?.signal?.addEventListener("abort", stop, { once: true });
			stream.once("close", () =>
				opts?.signal?.removeEventListener("abort", stop),
			);
			return { bytes, stream };
		},

		async writeVolume(pool, name, bytes, source, opts) {
			checkPool(pool);
			opts?.signal?.throwIfAborted();
			const v = volumeOf(pool, name);
			if (!Number.isSafeInteger(bytes) || bytes < 0)
				throw invalid("the byte count must be a whole number");
			const base = opts?.offset ?? 0;
			if (!Number.isSafeInteger(base) || base < 0)
				throw invalid("the offset must be a whole number");
			if (v.format === "raw" && bytes + base > v.capacityBytes)
				throw invalid("the data is larger than the volume");
			let got = 0;
			const stop = () => source.destroy(opts?.signal?.reason);
			opts?.signal?.addEventListener("abort", stop, { once: true });
			try {
				for await (const part of source) {
					const buf = Buffer.isBuffer(part)
						? part
						: Buffer.from(part as string);
					if (got + buf.length > bytes)
						throw invalid("the source gave more bytes than said");
					// like a file: every chunk lands where it belongs as it arrives, and every other byte stays as it was (nothing
					// is cut off at the end)
					const old = v.data ?? Buffer.alloc(0);
					const at = base + got;
					const merged = Buffer.alloc(Math.max(old.length, at + buf.length));
					old.copy(merged);
					buf.copy(merged, at);
					v.data = merged;
					got += buf.length;
					// a sparse raw volume takes what was written to it
					v.allocationBytes =
						v.format === "qcow2"
							? merged.length
							: Math.max(v.allocationBytes, merged.length);
					v.mtime = clock();
					options.onVolumeWrite?.(pool, name, merged);
				}
				opts?.signal?.throwIfAborted();
			} finally {
				opts?.signal?.removeEventListener("abort", stop);
			}
			if (got !== bytes) throw invalid("the source gave fewer bytes than said");
			v.mtime = clock();
		},

		async retire(name) {
			const r = recOf(name);
			if (r.detail.state !== "stopped")
				throw conflict(`${name} must be shut down before it is taken over`);
			if (r.snapshots.length > 0)
				throw conflict(`${name} has snapshots; delete them first`);
			if (r.backup) throw conflict(retireOnLayer(name));
			const xml = xmlOf(r);
			// like the real driver: the definition goes, the disks stay (and so would the UEFI variables and the TPM state)
			machines.delete(name);
			emit(name, "lifecycle", "Undefined Removed");
			return { xml };
		},

		async describeImage(file, format) {
			hostFile(file);
			const bytes = await readFile(file);
			const text = bytes.toString("utf8");
			// A test image may describe itself (a header with a backing file, say); an empty file is a plain image.
			if (text.startsWith("{")) return text;
			if (text === "")
				return JSON.stringify({ format, "virtual-size": 2 ** 30 });
			// The copy of a disk that came over a connection (a machine of another box) is the volume's own bytes: a qcow2 header.
			if (
				format === "qcow2" &&
				bytes.length >= 32 &&
				bytes.readUInt32BE(0) === 0x514649fb
			)
				return JSON.stringify({
					format,
					"virtual-size": Number(bytes.readBigUInt64BE(24)),
				});
			throw invalid(`this is not a ${format} image`);
		},

		async backupDisk(name, target, opts) {
			const r = recOf(name);
			if (!DiskTarget.safeParse(target).success)
				throw invalid("Invalid disk name");
			if (!/^[a-z0-9]{12}$/.test(opts.id)) throw invalid("Invalid backup id");
			const scratch = VM_DISK_POOLS.find(
				(p) => vmPoolDir(p) === opts.scratchDir,
			);
			if (!scratch)
				throw invalid("The copy goes into the machine pool directory");
			opts.signal?.throwIfAborted();
			const disk = r.detail.disks.find((d) => d.target === target);
			if (!disk) throw notFound(`${name} has no disk ${target}`);
			if (!disk.pool || !disk.volume)
				throw conflict("Only disks in the neod storage can be copied");
			const src = volumeOf(disk.pool, disk.volume);
			// a stopped machine's disk is converted to qcow2 from the format of the definition (like the real driver)
			if (
				r.detail.state === "stopped" &&
				routeOf(src, disk.format === "raw" ? "raw" : "qcow2") === "bytes"
			)
				throw invalid(
					`The disk ${disk.volume} cannot be converted to qcow2 here: its first bytes look like another image format`,
				);
			const volume = `neo-backup-${opts.id}-${target}.qcow2`;
			await opts.claim?.([volume]);
			if (volumes.has(volKey(active(scratch), volume)))
				throw conflict(`a volume named ${volume} already exists`);
			if (src.allocationBytes > available(scratch))
				throw conflict("There is not enough free space in the pool");
			volumes.set(volKey(scratch, volume), {
				pool: scratch,
				name: volume,
				capacityBytes: src.capacityBytes,
				allocationBytes: src.allocationBytes,
				format: "qcow2",
				mtime: clock(),
				...(src.data ? { data: src.data } : {}),
			});
			const running = r.detail.state === "running";
			if (running) await opts.onBegun?.();
			opts.onProgress?.(100);
			return {
				file: `${opts.scratchDir}/${volume}`,
				format: "qcow2" as const,
				bytes: src.allocationBytes,
				// Like the real driver: libvirt's backup-begin cannot quiesce, a running machine is copied crash-consistent.
				quiesced: false,
			};
		},

		async updateHardware(name, patch): Promise<HardwareResult> {
			const r = recOf(name);
			const parsed = HardwarePatch.safeParse(patch);
			if (!parsed.success) throw invalid("invalid hardware change");
			const p = parsed.data;
			const d = r.detail;
			const active = isActive(d);

			const nextMax =
				p.maxMemoryMiB ?? r.pending.maxMemoryMiB ?? d.maxMemoryMiB;
			const nextMem = p.memoryMiB ?? d.memoryMiB;
			if (nextMem > nextMax)
				throw invalid("the memory must not exceed the maximum memory");
			if (active && p.memoryMiB !== undefined && p.memoryMiB > d.maxMemoryMiB)
				throw invalid(
					"the memory is above the maximum of the running machine; restart to raise the maximum first",
				);
			if (p.network && !d.nics.some((nic) => nic.mac === p.network?.mac))
				throw notFound(`no network card with the address ${p.network.mac}`);
			if (p.secureBoot) {
				if (d.firmware === "bios")
					throw invalid("Secure Boot needs UEFI firmware");
				if (d.arch !== "x86_64")
					throw conflict("Secure Boot is only available on x86_64 machines");
				if (active)
					throw conflict("Shut the machine down to change Secure Boot");
			}

			const appliedLive: string[] = [];
			if (p.autostart !== undefined) {
				d.autostart = p.autostart;
				appliedLive.push("autostart");
			}
			if (p.memoryMiB !== undefined) {
				d.memoryMiB = p.memoryMiB;
				if (active)
					d.memoryUsedMiB = Math.min(d.memoryUsedMiB ?? 0, p.memoryMiB);
				appliedLive.push("memoryMiB");
			}
			const rest: HardwarePatch = {
				...(p.vcpus !== undefined ? { vcpus: p.vcpus } : {}),
				...(p.maxMemoryMiB !== undefined
					? { maxMemoryMiB: p.maxMemoryMiB }
					: {}),
				...(p.bootOrder ? { bootOrder: p.bootOrder } : {}),
				...(p.keymap ? { keymap: p.keymap } : {}),
				...(p.video ? { video: p.video } : {}),
				...(p.clipboard !== undefined ? { clipboard: p.clipboard } : {}),
				...(p.network ? { network: p.network } : {}),
				...(p.secureBoot ? { secureBoot: p.secureBoot } : {}),
			};
			if (active) {
				r.pending = { ...r.pending, ...rest };
			} else {
				const saved = r.pending;
				r.pending = rest;
				applyPending(r);
				r.pending = saved;
				appliedLive.push(...Object.keys(rest));
			}
			return {
				appliedLive,
				pendingRestart: [...view(r).pendingRestart],
			};
		},

		async expandDisk(name, target, newBytes) {
			diskTarget(target);
			const r = recOf(name);
			const disk = diskFor(r, target);
			if (!Number.isInteger(newBytes) || newBytes <= disk.capacityBytes)
				throw invalid(
					`the new size must be larger than the current ${disk.capacityBytes} bytes`,
				);
			if (disk.pool && disk.volume) {
				const v = volumes.get(volKey(disk.pool, disk.volume));
				if (v) {
					// a stopped machine's disk is resized by the volume, with the format of the definition (like the real driver)
					if (r.detail.state === "stopped")
						routeOf(v, disk.format === "raw" ? "raw" : "qcow2");
					if (
						v.format === "raw" &&
						newBytes - v.capacityBytes > available(v.pool)
					)
						throw conflict("There is not enough free space in the pool");
					v.capacityBytes = newBytes;
					if (v.format === "raw") v.allocationBytes = newBytes;
				}
			}
			disk.capacityBytes = newBytes;
		},

		async addDisk(name, sizeBytes, bus, opts) {
			const r = recOf(name);
			if (!DiskBus.safeParse(bus).success) throw invalid("unknown disk bus");
			if (!Number.isInteger(sizeBytes) || sizeBytes <= 0)
				throw invalid("the size must be a positive whole number of bytes");
			if (isActive(r.detail) && bus !== "virtio")
				throw conflict(
					"SATA and NVMe disks can be added while the machine is stopped",
				);
			// The real driver cannot do it either (libvirt 11): the mock must not offer what the host refuses.
			if (bus === "nvme")
				throw invalid(
					"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
				);
			const target = nextFree(r, bus === "virtio" ? "vd" : "sd");
			let k = r.detail.disks.length;
			const pool = active(opts?.pool ?? "neo-vms");
			while (
				volumes.has(volKey(pool, `${name}-disk${k}.qcow2`)) ||
				r.detail.disks.some((d) => d.volume === `${name}-disk${k}.qcow2`)
			)
				k++;
			const volume = `${name}-disk${k}.qcow2`;
			if (volume.length > 200) throw invalid("the machine name is too long");
			const allocationBytes = Math.min(sizeBytes, QCOW2_HEADER_BYTES);
			if (allocationBytes > available(pool))
				throw conflict("There is not enough free space in the pool");
			await opts?.claim?.([volume]);
			if (volumes.has(volKey(pool, volume)))
				throw conflict(`a volume named ${volume} already exists`);
			volumes.set(volKey(pool, volume), {
				pool,
				name: volume,
				capacityBytes: sizeBytes,
				allocationBytes,
				format: "qcow2",
				mtime: clock(),
			});
			r.detail.disks.push({
				target,
				bus,
				pool,
				volume,
				path: `${vmPoolDir(pool)}/${volume}`,
				format: "qcow2",
				capacityBytes: sizeBytes,
				allocationBytes,
				readonly: false,
			});
			return target;
		},

		async setCdrom(name, target, image) {
			if (target !== null) driveTarget(target);
			const r = recOf(name);
			const checked = image ? checkImage(image) : null;
			if (checked) await lookAtImage(checked);
			let drive = target
				? r.detail.cdroms.find((cd) => cd.target === target)
				: r.detail.cdroms[0];
			if (!drive) {
				if (target) throw notFound(`${name} has no drive ${target}`);
				if (!checked) return;
				if (isActive(r.detail))
					throw conflict("Add a CD drive while the machine is stopped");
				drive = {
					target: nextFree(r, "sd"),
					bus: "sata",
					image: null,
					path: null,
				};
				r.detail.cdroms.push(drive);
			}
			drive.image = checked;
			drive.path = checked
				? `${imageDir(checked.pool)}/${checked.volume}`
				: null;
			emit(name, "device-added", drive.target);
		},

		// ---- the safety snapshot of auto-update: an overlay the mock only keeps a name for (no disk data is held) ----

		async safetySupport(name) {
			return safetyFacts(recOf(name));
		},

		async safetySnapshot(name, idIn, opts) {
			const id = safetyId(idIn);
			const r = recOf(name);
			const facts = safetyFacts(r);
			if (!facts.ok) throw conflict(facts.reason);
			const disk = writableDisk(r) as MachineDetail["disks"][number];
			const base = disk.volume as string;
			const overlay = safetyOverlay(base, id);
			await opts?.claim?.([overlay]);
			const savedXml = xmlOf(r);
			const pool = disk.pool as VmPoolName;
			volumes.set(volKey(pool, overlay), {
				pool,
				name: overlay,
				capacityBytes: disk.capacityBytes,
				allocationBytes: OVERLAY_BYTES,
				format: "qcow2",
				mtime: clock(),
			});
			disk.volume = overlay;
			r.safety = { id, base, overlay };
			return { id, overlays: [overlay], savedXml };
		},

		async revertSafetySnapshot(name, idIn, savedXml) {
			const id = safetyId(idIn);
			const r = recOf(name);
			if (r.detail.state !== "stopped")
				throw conflict(
					`${name} must be shut off before its safety snapshot is reverted`,
				);
			let saved: ParsedDomain;
			try {
				saved = parseDomainXml(savedXml);
			} catch {
				throw invalid("The saved definition cannot be read");
			}
			if (saved.name !== name || saved.uuid !== r.detail.id)
				throw conflict(`The saved definition is not the one of ${name}`);
			if (r.safety && r.safety.id !== id)
				throw conflict(
					`${name} runs on a safety snapshot that is not the one of this run; nothing was reverted`,
				);
			if (saved.disks.some((d) => d.path.includes(".neo-au-")))
				throw invalid("The saved definition still points at an overlay");
			await api.defineXml(savedXml, "replace");
			for (const v of [...volumes.values()])
				if (v.name.endsWith(`.neo-au-${id}.qcow2`))
					volumes.delete(volKey(v.pool, v.name));
			const after = machines.get(name);
			if (after) after.safety = null;
		},

		async releaseSafetySnapshot(name, idIn) {
			const id = safetyId(idIn);
			const r = recOf(name);
			const disk = writableDisk(r);
			if (disk?.volume?.includes(".neo-au-")) {
				if (r.safety?.id !== id || r.snapshots.length > 0)
					throw conflict(
						`The disk of ${name} is not exactly the safety snapshot of this run; nothing was merged`,
					);
				if (r.detail.state !== "running")
					throw conflict(
						`${name} must be running to merge its safety snapshot; start it and try again`,
					);
				disk.volume =
					r.safety?.base ?? disk.volume.replace(/\.neo-au-.*$/, ".qcow2");
			}
			for (const v of [...volumes.values()])
				if (v.name.endsWith(`.neo-au-${id}.qcow2`))
					volumes.delete(volKey(v.pool, v.name));
			r.safety = null;
		},

		// ---- the backup snapshot: overlays the mock only keeps names for; the frozen base keeps its bytes ----

		async backupSnapshotSupport(name, targets) {
			return backupFacts(recOf(name), targets);
		},

		async beginBackupSnapshot(name, idIn, targets) {
			const id = backupId(idIn);
			const r = recOf(name);
			const facts = backupFacts(r, targets);
			if (!facts.ok) throw conflict(facts.reason);
			const disks = targets.map((target) => {
				const disk = diskFor(r, target);
				const base = disk.volume as string;
				return {
					target,
					pool: disk.pool as VmPoolName,
					base,
					overlay: `${base.replace(/\.[^.]*$/, "")}.neo-bk-${id}.qcow2`,
				};
			});
			for (const layer of disks) {
				const disk = diskFor(r, layer.target);
				volumes.set(volKey(layer.pool, layer.overlay), {
					pool: layer.pool,
					name: layer.overlay,
					capacityBytes: disk.capacityBytes,
					allocationBytes: OVERLAY_BYTES,
					format: "qcow2",
					mtime: clock(),
				});
				disk.volume = layer.overlay;
				disk.path = `${vmPoolDir(layer.pool)}/${layer.overlay}`;
			}
			r.backup = { id, disks };
			return {
				id,
				disks: disks.map(({ pool, ...layer }) => ({
					...layer,
					basePath: `${vmPoolDir(pool)}/${layer.base}`,
				})),
			};
		},

		async endBackupSnapshot(name, idIn, targets, opts) {
			const id = backupId(idIn);
			const r = recOf(name);
			// a layer of another run is not ours to merge (the real driver refuses it the same way)
			if (r.backup && r.backup.id !== id)
				throw new MergeRefused(
					"The disk is not exactly this backup's layer; nothing was merged",
				);
			const layers = r.backup?.id === id ? r.backup.disks : [];
			const part =
				targets?.some((t) => !layers.some((l) => l.target === t)) ?? false;
			if (layers.length > 0) opts?.judged?.(!part);
			for (const layer of layers) {
				const disk = r.detail.disks.find((d) => d.target === layer.target);
				if (disk) {
					disk.volume = layer.base;
					disk.path = `${vmPoolDir(layer.pool)}/${layer.base}`;
				}
			}
			// only the layers that were merged go (a stray file of the run is removeBackupLayer's)
			for (const layer of layers)
				volumes.delete(volKey(layer.pool, layer.overlay));
			if (layers.length > 0) r.backup = null;
			if (layers.length === 0) return "nothing";
			return part ? "part" : "merged";
		},

		async removeBackupLayer(volume, opts) {
			if (!/\.neo-bk-[a-z0-9]{12}\.qcow2$/.test(volume))
				throw invalid("That is not the layer of a backup");
			const at = vmVolumeOfRef(volume);
			const v = volumeOf(at.pool, at.volume);
			// the mock keeps no bytes of a layer: one that grew was written into
			if (v.allocationBytes > OVERLAY_BYTES) return "data";
			if (usedByMachine(at.pool, at.volume)) return "used";
			if (!opts.remove) return "empty";
			volumes.delete(volKey(at.pool, at.volume));
			return "removed";
		},

		async backupOverlayBytes(name, idIn) {
			const id = backupId(idIn);
			const r = recOf(name);
			if (r.backup?.id !== id) return 0;
			let total = 0;
			for (const layer of r.backup.disks)
				total +=
					volumes.get(volKey(layer.pool, layer.overlay))?.allocationBytes ?? 0;
			return total;
		},

		async backupLayers() {
			return { layers: await api.backupOverlays(), unread: [] };
		},

		async backupLayerVolumes() {
			return [...volumes.values()].flatMap((v) =>
				isVmDiskPool(v.pool) && /\.neo-bk-[a-z0-9]{12}\.qcow2$/.test(v.name)
					? [
							{
								volume: vmVolumeRef(v.pool, v.name),
								allocationBytes: v.allocationBytes,
							},
						]
					: [],
			);
		},

		async backupOverlays() {
			const found: { id: string; volume: string; machine: string | null }[] =
				[];
			for (const v of volumes.values()) {
				const m = /\.neo-bk-([a-z0-9]{12})\.qcow2$/.exec(v.name);
				if (!isVmDiskPool(v.pool) || !m?.[1]) continue;
				const user = [...machines.values()].find((r) =>
					r.detail.disks.some((d) => d.pool === v.pool && d.volume === v.name),
				);
				found.push({
					id: m[1],
					volume: vmVolumeRef(v.pool, v.name),
					machine: user?.detail.name ?? null,
				});
			}
			return found;
		},

		async snapshots(name) {
			return structuredClone(recOf(name).snapshots);
		},

		async createSnapshot(name, input, opts) {
			const r = recOf(name);
			if (!SnapshotName.safeParse(input.snapshot).success)
				throw invalid("invalid snapshot name");
			if (
				input.description.length > 500 ||
				/[\p{Cc}\p{Zl}\p{Zp}]/u.test(input.description.replaceAll("\n", ""))
			)
				throw invalid("invalid snapshot description");
			if (r.snapshots.some((s) => s.name === input.snapshot))
				throw conflict(`a snapshot named ${input.snapshot} already exists`);
			const d = r.detail;
			const kind = support(r);
			if (kind.strategy === "none")
				throw conflict(kind.offline.reason ?? "Snapshots are not possible");
			if (isActive(d) && d.tpm && !tpmLive) throw conflict(TPM_LIVE_REASON);
			const external = kind.strategy === "external";
			// An external snapshot of a running machine has the RAM only when asked for; an internal one always (L8).
			const withMemory = isActive(d) && (!external || input.memory);
			const state = withMemory
				? snapshotState(d)
				: isActive(d)
					? "disk-snapshot"
					: "shutoff";
			const files = external
				? externalFiles(r, input.snapshot, withMemory)
				: [];
			if (files.length > 0)
				await opts?.claim?.(files.map((f) => vmVolumeRef(f.pool, f.name)));
			// as the real driver (and libvirt for an overlay): the files a snapshot makes are new
			const there = files.find((f) => volumes.has(volKey(f.pool, f.name)));
			if (there)
				throw conflict(
					`The file ${there.name} is already there; remove it before this snapshot is taken`,
				);
			// what libvirt keeps with the snapshot: the definition as it is now, and the files the snapshot makes
			const pathOf = (file: { pool: VmPoolName; name: string }) =>
				`${vmPoolDir(file.pool)}/${file.name}`;
			snapshotXml.set(
				`${name}/${input.snapshot}`,
				[
					`<domainsnapshot><name>${input.snapshot}</name>`,
					...files
						.filter((f) => f.name.endsWith(".mem"))
						.map((f) => `<memory snapshot='external' file='${pathOf(f)}'/>`),
					"<disks>",
					...files
						.filter((f) => !f.name.endsWith(".mem"))
						.map(
							(f) =>
								`<disk name='x' snapshot='external' type='file'><driver type='qcow2'/><source file='${pathOf(f)}'/></disk>`,
						),
					"</disks>",
					buildDomainXml(specOfDetail(d)),
					"</domainsnapshot>",
				].join("\n"),
			);
			const parent = r.snapshots.find((s) => s.current)?.name ?? null;
			for (const s of r.snapshots) s.current = false;
			const snapshot: Snapshot = {
				name: input.snapshot,
				description: input.description,
				createdAt: clock(),
				state,
				includesMemory: withMemory,
				kind: external ? "external" : "internal",
				parent,
				current: true,
				sizeBytes: null,
				memoryBytes: null,
			};
			r.snapshots.push(snapshot);
			snapshotFreed.set(snapshot, { ...r.freed });
			if (external) {
				for (const file of externalFiles(r, input.snapshot, withMemory)) {
					const isMemory = file.name.endsWith(".mem");
					const bytes = isMemory ? d.memoryMiB * 2 ** 20 : OVERLAY_BYTES;
					volumes.set(volKey(file.pool, file.name), {
						pool: file.pool,
						name: file.name,
						// an overlay is as large as its disk (and, like a file libvirt made, it holds a qcow2 header)
						capacityBytes: isMemory
							? bytes
							: Math.max(d.diskCapacityBytes, QCOW2_HEADER_BYTES),
						allocationBytes: bytes,
						format: isMemory ? "raw" : "qcow2",
						mtime: clock(),
					});
				}
			}
			return structuredClone(snapshot);
		},

		async revertSnapshot(name, snapshot) {
			snapshotName(snapshot);
			const r = recOf(name);
			const target = r.snapshots.find((s) => s.name === snapshot);
			if (!target) throw notFound(`${name} has no snapshot ${snapshot}`);
			const d = r.detail;
			if (target.kind === "external" && !target.includesMemory) {
				// A disk-only revert leaves a stopped machine stopped; a running one restarts from the disk (L9).
				if (isActive(d)) {
					setStopped(r);
					emit(name, "lifecycle", "Stopped Destroyed");
					setRunning(r);
					emit(name, "lifecycle", "Started Snapshot");
				}
			} else if (target.state === "shutoff") {
				if (d.state !== "stopped") {
					setStopped(r);
					emit(name, "lifecycle", "Stopped Destroyed");
				}
			} else {
				if (d.state === "stopped" || d.state === "crashed") {
					setRunning(r);
					emit(name, "lifecycle", "Started Snapshot");
				}
				if (target.state === "paused") {
					d.state = "paused";
					d.pausedReason = "user";
					d.cpuPercent = null;
				} else {
					d.state = "running";
					d.pausedReason = null;
				}
			}
			// the definition of that time comes back with it
			r.freed = { ...(snapshotFreed.get(target) ?? NOT_SAID) };
			for (const s of r.snapshots) s.current = s.name === snapshot;
		},

		async deleteSnapshot(name, snapshot) {
			snapshotName(snapshot);
			const r = recOf(name);
			const index = r.snapshots.findIndex((s) => s.name === snapshot);
			const gone = r.snapshots[index];
			if (!gone) throw notFound(`${name} has no snapshot ${snapshot}`);
			if (
				gone.kind === "external" &&
				gone.current &&
				r.snapshots.some((s) => s.parent === gone.name)
			)
				throw conflict(NON_LEAF);
			r.snapshots.splice(index, 1);
			snapshotXml.delete(`${name}/${gone.name}`);
			if (gone.kind === "external")
				for (const file of externalFiles(r, gone.name, gone.includesMemory))
					volumes.delete(volKey(file.pool, file.name));
			for (const s of r.snapshots) {
				if (s.parent === gone.name) s.parent = gone.parent;
			}
			if (gone.current && gone.parent) {
				const parent = r.snapshots.find((s) => s.name === gone.parent);
				if (parent) parent.current = true;
			}
		},

		async stats(): Promise<DomainStats[]> {
			const now = clock();
			return [...machines.values()]
				.filter(
					(r) => r.detail.state === "running" || r.detail.state === "paused",
				)
				.map((r) => {
					const d = r.detail;
					const elapsedMs = Math.max(0, now - (d.startedAt ?? now));
					const mem = d.memoryMiB * 1024;
					const used = (d.memoryUsedMiB ?? 0) * 1024;
					return {
						name: d.name,
						uuid: d.id,
						state: d.state === "paused" ? 3 : 1,
						at: now,
						// The load the machine was seeded with, so the rate between two samples reads back as that percentage.
						cpuTimeNs: Math.floor(
							elapsedMs * 1e6 * d.vcpus * ((d.cpuPercent ?? 5) / 100),
						),
						vcpus: d.vcpus,
						balloonCurrentKiB: mem,
						balloonAvailableKiB: mem,
						balloonUnusedKiB: Math.max(0, mem - used),
						blockRdBytes: Math.floor(elapsedMs * 1000),
						blockWrBytes: Math.floor(elapsedMs * 400),
						netRxBytes: Math.floor(elapsedMs * 200),
						netTxBytes: Math.floor(elapsedMs * 80),
					};
				});
		},

		async addresses(name) {
			const r = recOf(name);
			if (r.detail.state !== "running" || !r.detail.ip) return null;
			return { ip: r.detail.ip, source: r.detail.ipSource ?? "agent" };
		},

		async agentInfo(name) {
			const r = recOf(name);
			return r.detail.state === "running" && r.knownIp
				? ["guest-ping", "guest-info", "guest-network-get-interfaces"]
				: null;
		},

		async consoleSocket(name) {
			const r = recOf(name);
			if (r.detail.state !== "running")
				throw conflict(`${name} is not running`);
			let server = consoles.get(name);
			if (!server) {
				// One private directory per mock driver: two drivers in one process must not share socket names.
				if (consoleDir === null) {
					consoleDir = mkdtempSync(
						join(tmpdir(), `neo-mock-vnc-${process.pid}-`),
					);
					removeAtExit(consoleDir);
				}
				// A new path for every start, like libvirt's. Short: a unix socket path is limited to about 100 bytes.
				server = startFakeRfb(
					join(consoleDir, `vnc-${++consoleStarts}.sock`),
					name,
				);
				consoles.set(name, server);
				server.catch(() => consoles.delete(name));
			}
			return (await server).path;
		},

		async screenshot(name, file, opts) {
			if (opts?.signal?.aborted)
				throw opts.signal.reason ?? new Error("aborted");
			const path = hostFile(file);
			const r = recOf(name);
			if (r.detail.state !== "running")
				throw conflict(`${name} is not running`);
			await writeFile(path, FAKE_SCREENSHOT);
		},

		async convertImage(src, dst, format, onProgress) {
			hostFile(src);
			hostFile(dst);
			if (!(await stat(src).catch(() => null))?.isFile())
				throw notFound(`no file ${src}`);
			// The mock holds no disk data: the output is a small file that says what it stands for, or an empty QCOW2 image, which the
			// library takes.
			onProgress?.(50);
			await writeFile(
				dst,
				format === "qcow2-compressed"
					? qcow2Header({ sizeBytes: 8 * 2 ** 30 })
					: `mock ${format} image\n`,
				{ mode: 0o600 },
			);
			onProgress?.(100);
		},

		async dumpXml(name) {
			const r = recOf(name);
			return xmlOf(r);
		},

		async definitions(name) {
			const r = recOf(name);
			return [
				{ kind: "persistent" as const, xml: await api.dumpXml(name) },
				...(r.savedState
					? [{ kind: "managed-save" as const, xml: await api.dumpXml(name) }]
					: []),
				...r.snapshots.flatMap((s) => {
					const xml = snapshotXml.get(`${name}/${s.name}`);
					return xml ? [{ kind: "snapshot" as const, xml }] : [];
				}),
			];
		},

		async volumeHolders(pool, volume) {
			return holdersIn(await holdingsOf(api), pool, volume);
		},

		firmwareHolders: (who) => firmwareHoldersOf(api, who),

		// the mock keeps its volumes in memory: written is durable
		async flushPool(pool) {
			if (!isVmDiskPool(pool))
				throw new NeoError("INVALID", "Only the machine storage is flushed");
		},

		async defineXml(xml, mode) {
			const parsed = parseDomainXml(xml);
			const existing = machines.get(parsed.name);
			if (mode === "create") {
				if (existing)
					throw conflict(`a machine named ${parsed.name} already exists`);
				if ([...machines.values()].some((m) => m.detail.id === parsed.uuid))
					throw conflict("a machine with this UUID already exists");
				await api.define(specOfParsed(parsed));
				const made = machines.get(parsed.name) as Rec;
				made.freed.saved = parsed.freedMemory;
				made.place = placeOf(xml, xmlOf(made));
				return { name: parsed.name, uuid: parsed.uuid };
			}
			if (!existing || existing.detail.id !== parsed.uuid)
				throw conflict(
					`${parsed.name} is not the machine this definition belongs to`,
				);
			// In place: the state, the snapshots and the identity stay; the disks and the adapters follow the definition.
			const spec = specOfParsed(parsed);
			// all its disks lie outside the pools: one stands in for the definition and goes again below
			const [first] = parsed.disks;
			const standsIn = spec.disks.length === 0 && first !== undefined;
			if (standsIn)
				spec.disks.push({
					target: first.target,
					bus: first.bus as DiskBus,
					pool: "neo-vms",
					volume: `${outside(first.target)}.qcow2`,
					format: "qcow2",
				});
			const previous = existing;
			machines.delete(parsed.name);
			try {
				await api.define(spec);
			} catch (error) {
				machines.set(parsed.name, previous);
				throw error;
			}
			const next = machines.get(parsed.name) as Rec;
			next.freed = { saved: parsed.freedMemory, live: previous.freed.live };
			next.place = placeOf(xml, xmlOf(next));
			if (standsIn) next.detail.disks = [];
			// a disk outside the pools is not in the spec: it is as the definition says, with the size it had
			for (const d of parsed.disks) {
				if (isVmDiskPool(d.pool) || !d.path) continue;
				const had = previous.detail.disks.find((x) => x.path === d.path);
				next.detail.disks.push({
					target: d.target,
					bus: d.bus,
					pool: d.pool,
					volume: d.volume,
					path: d.path,
					format: d.format,
					capacityBytes: had?.capacityBytes ?? 0,
					allocationBytes: had?.allocationBytes ?? 0,
					readonly: d.readonly,
				});
			}
			next.savedState = previous.savedState;
			// a running machine keeps the files it has open
			if (previous.detail.state !== "stopped")
				next.live =
					previous.live ??
					new Map(previous.detail.disks.map((d) => [d.target, d.path]));
			next.detail = {
				...next.detail,
				autostart: previous.detail.autostart,
				state: previous.detail.state,
				startedAt: previous.detail.startedAt,
				stoppedAt: previous.detail.stoppedAt,
				snapshots: previous.detail.snapshots,
				snapshotCount: previous.detail.snapshotCount,
			};
			next.snapshots = previous.snapshots;
			// the guest keeps its address (a real machine gets it from the network again)
			next.knownIp = previous.knownIp;
			return { name: parsed.name, uuid: parsed.uuid };
		},
	};
	return api;
}

/** Stands in a spec for a disk outside the pools, until `xmlOf` puts its path there. */
const outside = (target: string): string => `outside-${target}`;

/** The spec a mock machine would have been defined from (the mock keeps details, not specs). */
function specOfDetail(d: MachineDetail): DomainSpec {
	return {
		name: d.name,
		uuid: d.id,
		title: d.title,
		arch: d.arch === "aarch64" ? "aarch64" : "x86_64",
		accel: "tcg",
		preset: d.preset ?? "other",
		vcpus: d.vcpus,
		memoryMiB: d.memoryMiB,
		maxMemoryMiB: d.maxMemoryMiB,
		firmware:
			d.firmware === "bios"
				? { kind: "bios" }
				: { kind: "uefi", secureBoot: d.firmware === "uefi-secure" },
		tpm: d.tpm,
		disks: d.disks.map((disk) => ({
			target: disk.target,
			bus: disk.bus as DiskBus,
			...(isVmDiskPool(disk.pool) && disk.volume
				? { pool: disk.pool, volume: disk.volume }
				: { pool: "neo-vms" as const, volume: outside(disk.target) }),
			format: disk.format === "raw" ? ("raw" as const) : ("qcow2" as const),
		})),
		cdroms: d.cdroms.map((cd) => ({ target: cd.target, image: cd.image })),
		nics: d.nics.map((nic) => ({
			mac: nic.mac,
			model: nic.model === "e1000e" ? ("e1000e" as const) : ("virtio" as const),
			source:
				nic.source.kind === "bridge"
					? { kind: "bridge" as const, bridge: nic.source.bridge }
					: { kind: "nat" as const },
		})),
		keymap: d.keymap ?? "en-us",
		video: d.video as DomainSpec["video"],
		bootOrder: d.bootOrder,
		clipboard: d.clipboard,
		createdAt: 0,
	};
}

/** The reverse of the builder for the mock: a definition read back into the spec the mock defines machines from. */
function specOfParsed(p: ParsedDomain): DomainSpec {
	return {
		name: p.name,
		uuid: p.uuid,
		title: p.title,
		arch: p.arch === "aarch64" ? "aarch64" : "x86_64",
		accel: p.type === "kvm" ? "kvm" : "tcg",
		preset: p.neo?.preset ?? "other",
		vcpus: p.vcpus,
		memoryMiB: Math.round(p.currentMemoryKiB / 1024),
		maxMemoryMiB: Math.round(p.memoryKiB / 1024),
		firmware:
			p.firmware === "bios"
				? { kind: "bios" }
				: { kind: "uefi", secureBoot: p.firmware === "uefi-secure" },
		tpm: p.tpm,
		disks: p.disks.flatMap((d) =>
			isVmDiskPool(d.pool) && d.volume
				? [
						{
							target: d.target,
							bus: d.bus as DiskBus,
							pool: d.pool,
							volume: d.volume,
							format:
								d.format === "raw" ? ("raw" as const) : ("qcow2" as const),
						},
					]
				: p.disks.length === 0
					? []
					: [],
		),
		cdroms: p.cdroms.map((c) => ({ target: c.target, image: c.image })),
		nics: p.nics.map((n) => ({
			mac: n.mac,
			model: n.model === "e1000e" ? ("e1000e" as const) : ("virtio" as const),
			source:
				n.source.kind === "bridge"
					? { kind: "bridge" as const, bridge: n.source.bridge }
					: { kind: "nat" as const },
		})),
		keymap: p.keymap ?? "en-us",
		video: p.video as DomainSpec["video"],
		bootOrder: p.bootOrder,
		clipboard: p.vdagent,
		createdAt: p.neo?.createdAt ?? 0,
	};
}
