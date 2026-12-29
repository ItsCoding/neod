import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	rmSync,
	statfsSync,
	statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { HostDrivers, VmDriver } from "@neo/host";
import { NVRAM_DIR } from "@neo/host";
import {
	BoxId,
	CreateMachineInput,
	FirstStartUser,
	formatSize,
	ImageRef,
	ISO_UPLOAD,
	isVmDiskPool,
	NeoError,
	poolOfPlace,
	SshPublicKey,
	type VmPoolName,
} from "@neo/shared";
import { z } from "zod";
import { qemuFormat, readImageHead } from "../../images/heads.js";
import { convertLimit } from "../../images/room.js";
import { firstSeed, identitySeed, quietSeed } from "../../images/seed.js";
import { putSeed, seedImage, seedName } from "../../images/seed-volumes.js";
import { keepFirmware, keptText } from "../../machines/firmware-kept.js";
import { copyImage, imageSha256 } from "../../machines/image-copy.js";
import {
	presetIsBios,
	specFor,
	VIRTIO_WIN_ISO,
} from "../../machines/presets.js";
import { FIRST_USER_FILE } from "../files.js";
import { takeHandedOver } from "../hand-over.js";
import { defineJob } from "../service.js";
import {
	boxesOf,
	goneIsDone,
	helperOfJob,
	type LeftoverNotes,
	leftoverNotes,
	undoNeeds,
	vmOfJob,
	whileAway,
} from "./on-box.js";

export const GIB = 2 ** 30;
/** How often the copy of an image tells how far it is. */
const PROGRESS_MS = 500;
/** The largest disk a machine may have (`CreateMachineInput.diskGiB`); an imported image is held to it too. */
export const MAX_DISK_GIB = 4096;

/**
 * An image the job brings into the library of the machine's box before anything else: `from` is where it lies. `there` says that
 * the box has a file of that name and size already, which is then compared instead of copied.
 */
export const ImageToCopy = z.strictObject({
	image: ImageRef,
	from: BoxId,
	bytes: z.number().int().nonnegative(),
	there: z.boolean(),
	/** What the owner calls the box it lies on. */
	fromName: z.string().max(100).optional(),
});
export type ImageToCopy = z.infer<typeof ImageToCopy>;

/** How much of the images is on disk at this percentage of the copy steps: each one is written, then read back. */
export function copiedBytes(copies: ImageToCopy[], percent: number): number {
	let done = (copies.reduce((sum, c) => sum + c.bytes * 2, 0) * percent) / 100;
	let written = 0;
	for (const copy of copies) {
		if (!copy.there) written += Math.min(Math.max(done, 0), copy.bytes);
		done -= copy.bytes * 2;
	}
	return written;
}

/** What `FIRST_USER_FILE` holds (`jobs/hand-over.ts`). */
export const FirstUserHandedOver = z.strictObject({
	user: FirstStartUser,
	sshKey: SshPublicKey.optional(),
	passwordHash: z.string().max(256).optional(),
	guestAgent: z.boolean(),
	copy: z.boolean().optional(),
});

/**
 * The request without its `opId` and without what the first start gives (a job's parameters are kept), plus the uuid the new machine gets
 * (known to the router before the job starts).
 */
export const MachineCreateParams = CreateMachineInput.omit({
	opId: true,
	firstStart: true,
	ownIdentity: true,
}).extend({
	uuid: z.uuid(),
	/** The CD neod makes for the first start: a new user, an identity of its own, or (`quiet`) nothing to do. */
	seed: z.enum(["first", "identity", "quiet"]).optional(),
	/** The machine whose instance id a quiet CD keeps; its own UUID when absent. */
	seedInstance: z.uuid().optional(),
	/** The room the disk guard reserved for this job; a restart of neo takes the same reservation again. */
	reserveBytes: z.number().int().nonnegative().optional(),
	/** What of it was kept for the converted file of an import (`images/room.ts`). */
	convertBytes: z.number().int().nonnegative().optional(),
	/** The images to bring to the box first (server-built, never from a request): the install image, the Windows drivers. */
	copies: z.array(ImageToCopy).max(2).optional(),
	/** What the owner calls the box the machine is made on, for the words of the steps. */
	boxName: z.string().max(100).optional(),
	/** False when the box has no whole driver image for Windows and none is brought: none is attached then. */
	drivers: z.literal(false).optional(),
});
export type MachineCreateParams = z.infer<typeof MachineCreateParams>;

/** The boxes a create job works on: the machine's, and the ones it reads an image from. */
function boxesOfCreate(p: MachineCreateParams): BoxId[] {
	const { source } = p;
	const read = [
		...(p.copies ?? []).map((c) => c.from),
		...(source.kind === "import" && source.from ? [source.from] : []),
	].filter((box) => box !== "local");
	return [...new Set([...boxesOf(p), ...read])];
}

/**
 * Brings every image of `copies` into the library of the machine's box and checks it there; an image that is there already under
 * that name is compared with the original, and another one stops the job (nothing is written over).
 */
async function bringImages(
	host: HostDrivers,
	p: MachineCreateParams,
	ctx: {
		signal: AbortSignal;
		progress(percent: number | null, message: string): void;
	},
	left: LeftoverNotes,
	step: (index: number, state: "running" | "done") => void,
): Promise<void> {
	const copies = p.copies ?? [];
	const boxName = p.boxName ?? "this server";
	const side = (box: BoxId, label: string) => ({
		vm: vmOfJob(host, box),
		label,
	});
	const to = side(p.box ?? "local", boxName);
	// every image crosses once and is read back once
	const total = Math.max(
		1,
		copies.reduce((sum, c) => sum + c.bytes * 2, 0),
	);
	let before = 0;
	let told = 0;
	for (const [index, copy] of copies.entries()) {
		step(index, "running");
		const name = copy.image.volume;
		const from = side(
			copy.from,
			copy.fromName ??
				(copy.from === "local" ? "this server" : "the other box"),
		);
		const report = (done: number, what: string) => {
			const t = Date.now();
			if (t - told < PROGRESS_MS && done < copy.bytes * 2) return;
			told = t;
			ctx.progress(
				Math.min(99, Math.round((100 * (before + done)) / total)),
				`${what} ${name}: ${formatSize(Math.min(done, copy.bytes))} of ${formatSize(copy.bytes)}`,
			);
		};
		if (copy.there) {
			let done = 0;
			const onBytes = (n: number) => {
				done += n;
				report(done, "Checking");
			};
			const here: ImageRef = { pool: "neo-iso", volume: name };
			const original = await imageSha256(from, copy.image, ctx.signal, {
				onBytes,
			});
			const own = await imageSha256(to, here, ctx.signal, { onBytes });
			if (own.sha256 !== original.sha256)
				throw new NeoError(
					"CONFLICT",
					`${boxName} has another image named ${name}. Delete or rename one of the two, then try again`,
				);
		} else
			await copyImage({
				from,
				to,
				image: copy.image,
				left,
				signal: ctx.signal,
				onProgress: (done) =>
					report(done, done > copy.bytes ? "Checking" : "Copying"),
			});
		before += copy.bytes * 2;
		step(index, "done");
	}
}

/** The only VMDK layouts that keep everything in the one file (the others name extent files next to it). */
const VMDK_SELF_CONTAINED = new Set(["monolithicSparse", "streamOptimized"]);
/** How long the undo waits for libvirt to finish a volume it is still building, and how often it asks. */
const UNDO_WAIT_MS = 5 * 60_000;
const UNDO_POLL_MS = 2_000;
/** Runs a program with an argument list (never a shell). A seam so tests need no `xz` or `qemu-img`. */
export type RunTool = (
	file: string,
	args: string[],
	opts: {
		signal: AbortSignal;
		stdoutFile?: string;
		maxOutputBytes?: number;
		/** Wall-clock limit: the program is killed after this long. */
		timeoutMs?: number;
		/** Address-space limit (`prlimit --as`) for a program that parses a file nobody vouches for. */
		maxMemoryBytes?: number;
		/** CPU-time limit in seconds (`prlimit --cpu`). */
		maxCpuSeconds?: number;
		/** The largest file it may write (`prlimit --fsize`); `FileTooLarge` when it wanted more. */
		maxFileBytes?: number;
	},
) => Promise<string>;

/** A program was stopped because a file it wrote reached `maxFileBytes`. */
export class FileTooLarge extends Error {}

/**
 * Limits for `qemu-img` on an image of unknown origin. `info` only reads a header, so a crafted one that makes it spin
 * or allocate is stopped early; `convert` and `resize` legitimately run long, but not without bound.
 */
export const INFO_LIMITS = {
	timeoutMs: 60_000,
	maxMemoryBytes: 1 * GIB,
	maxCpuSeconds: 30,
};
export const CONVERT_LIMITS = {
	timeoutMs: 6 * 3_600_000,
	maxMemoryBytes: 4 * GIB,
};
/** `xz -dc` is bounded by the size it may write; this bounds the time. */
export const DECOMPRESS_LIMITS = { timeoutMs: 2 * 3_600_000 };

/** The command line of a limited program: `prlimit` sets the limits and then runs it (same process, same signals). */
export function limitedCommand(
	file: string,
	args: string[],
	opts: Pick<
		Parameters<RunTool>[2],
		"maxMemoryBytes" | "maxCpuSeconds" | "maxFileBytes"
	>,
): { file: string; args: string[] } {
	const limits = [
		...(opts.maxMemoryBytes ? [`--as=${opts.maxMemoryBytes}`] : []),
		...(opts.maxCpuSeconds ? [`--cpu=${opts.maxCpuSeconds}`] : []),
		// the program is stopped by a signal then, which would leave a core dump
		...(opts.maxFileBytes ? [`--fsize=${opts.maxFileBytes}`, "--core=0"] : []),
	];
	return limits.length === 0
		? { file, args }
		: { file: "prlimit", args: [...limits, "--", file, ...args] };
}

export const defaultRunTool: RunTool = (fileIn, argsIn, opts) =>
	new Promise<string>((resolve, reject) => {
		const { file, args } = limitedCommand(fileIn, argsIn, opts);
		const out = opts.stdoutFile ? openSync(opts.stdoutFile, "w", 0o600) : null;
		const child = spawn(file, args, {
			stdio: ["ignore", out ?? "pipe", "pipe"],
			signal: opts.signal,
		});
		let timedOut = false;
		const timer = opts.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					child.kill("SIGKILL");
				}, opts.timeoutMs)
			: null;
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < 1_000_000) stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < 10_000) stderr += chunk.toString("utf8");
		});
		// A decompression bomb is stopped by the size of what it wrote.
		const watch =
			opts.stdoutFile && opts.maxOutputBytes
				? setInterval(() => {
						try {
							if (
								statSync(opts.stdoutFile as string).size >
								(opts.maxOutputBytes ?? 0)
							)
								child.kill("SIGKILL");
						} catch {
							// the file is gone: the process ends on its own
						}
					}, 1000)
				: null;
		const done = () => {
			if (watch) clearInterval(watch);
			if (timer) clearTimeout(timer);
			if (out !== null) closeSync(out);
		};
		child.on("error", (error) => {
			done();
			reject(error);
		});
		child.on("close", (code, signal) => {
			done();
			if (code === 0) resolve(stdout);
			else if (opts.signal.aborted) reject(new Error("cancelled"));
			else if (
				opts.maxFileBytes &&
				(signal === "SIGXFSZ" || /File too large/i.test(stderr))
			)
				reject(new FileTooLarge(`${fileIn} wrote more than it may`));
			else if (timedOut)
				reject(
					new Error(
						`${fileIn} did not finish within ${Math.round((opts.timeoutMs ?? 0) / 1000)} s and was stopped`,
					),
				);
			else
				reject(
					new Error(
						`${fileIn} ${signal ? `was stopped (${signal})` : `failed (${code})`}: ${stderr.trim().split("\n")[0] ?? ""}`,
					),
				);
		});
	});

/** The programs of a job on this host: the mock host answers for `qemu-img` itself, so that it works where none is installed. */
export const toolsOf = ({ qemuImg }: Pick<HostDrivers, "qemuImg">): RunTool =>
	qemuImg
		? (file, args, opts) =>
				file === "qemu-img" ? qemuImg(args) : defaultRunTool(file, args, opts)
		: defaultRunTool;

export interface MachineCreateDeps {
	runTool?: RunTool;
	/** Where staged images live: `<dir>/<jobId>`. */
	stagingDir?: string;
	/** The free room of the file system a folder is on. */
	freeBytes?: (dir: string) => number;
	/** Whether a file exists on the host libvirt runs on (a test runs the job away from it). */
	fileExists?: (path: string) => boolean;
	/** A pause after each step, so the progress of a mock machine can be seen. */
	stepDelayMs?: () => number;
	/** How the undo waits for a volume that libvirt is still building (tests make it instant). */
	undoWait?: {
		maxMs: number;
		pollMs: number;
		sleep: (ms: number) => Promise<void>;
		/** The clock `maxMs` is measured on (default `Date.now`). */
		now?: () => number;
	};
}

const freeOn = (dir: string): number => {
	const { bavail, bsize } = statfsSync(dir);
	return bavail * bsize;
};
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

class Cancelled extends Error {
	constructor() {
		super("cancelled");
	}
}

/**
 * Makes a machine: its disk, its definition, its first start. Whatever fails (or is cancelled) is undone in reverse:
 * a defined machine is deleted with its disks, volumes made so far are deleted. The one failing step names the cause.
 */
export function createMachineCreateJob(deps: MachineCreateDeps = {}) {
	const fileExists = deps.fileExists ?? existsSync;
	const undoWait = deps.undoWait ?? {
		maxMs: UNDO_WAIT_MS,
		pollMs: UNDO_POLL_MS,
		sleep,
	};
	return defineJob({
		kind: "machine.create",
		params: MachineCreateParams,
		// The images come first, one step each: `machines/image-copies.ts` reads an image's step to know that it is whole.
		steps: (p) => [
			...(p.copies ?? []).map((c) => {
				const where = p.boxName ?? "this server";
				return c.there
					? `Check ${c.image.volume} on ${where}`
					: `Copy ${c.image.volume} to ${where}`;
			}),
			"Create the disk",
			"Define the machine",
			...(p.startAfter ? ["Start the machine"] : []),
		],
		target: (p) => p.name,
		boxes: (p) => boxesOfCreate(p),
		// a stopped creation deletes what it made through libvirt, after the helper has copied UEFI and TPM files aside
		stopAfter: (p) => undoNeeds(p),
		// It converts and decompresses images from the library: no network.
		offline: true,
		// A cancel waits for the undo; a volume that libvirt is still building is waited for (see `deleteVolumeWhenFree`).
		stopTimeoutSec: 600,
		async run(ctx) {
			const runTool = deps.runTool ?? toolsOf(ctx.host);
			const p = ctx.params;
			const vm = vmOfJob(ctx.host, p.box);
			// where every disk of the machine goes; the server made the place ready before it started the job
			const pool = poolOfPlace(p.place ?? "system");
			const stepDelay =
				deps.stepDelayMs ??
				(() => Number(process.env.NEO_JOB_STEP_DELAY_MS ?? 0) || 0);
			const check = () => {
				if (ctx.signal.aborted) throw new Cancelled();
			};
			const pause = async () => {
				const ms = stepDelay();
				if (ms > 0) await sleep(ms);
				check();
			};
			// Every volume is written down BEFORE the call that makes it: a call that dies with the job (a cancel, the
			// 6 h limit) may still leave the volume behind, because libvirtd finishes what it began.
			// On another box the same list is kept in the job's folder too (`leftovers.json`): what the undo cannot remove because the box
			// is away, or because this process was killed, is removed by the server when the box is back.
			const left = leftoverNotes(ctx, p.box);
			const created: string[] = [];
			// the CDs for the first start, in the library of the box
			const seeds: string[] = [];
			const makeSeed = async (file: string, content: Buffer) => {
				const volume = { kind: "volume" as const, pool: "neo-iso", name: file };
				seeds.push(file);
				left.note(volume);
				await putSeed(vm, file, content);
				await left.mark(volume, vm);
			};
			const make = async (volume: string, create: () => Promise<void>) => {
				created.push(volume);
				left.note({ kind: "volume", pool, name: volume });
				try {
					await create();
					// As it is now (a copy is whole, a new disk is empty); a job that writes it more marks it again when it has.
					await left.mark({ kind: "volume", pool, name: volume }, vm);
				} catch (error) {
					// The name was taken: that volume is someone else's, and the undo must never delete it.
					if (error instanceof NeoError && error.code === "CONFLICT") {
						created.splice(created.lastIndexOf(volume), 1);
						left.clear({ kind: "volume", pool, name: volume });
					}
					throw error;
				}
			};
			// libvirt names a machine's UEFI file after the name it is made with and keeps it when the machine is renamed, and it uses a file
			// that is there as it is: a new machine of the old name would share it, write into it and delete it with itself.
			const assertUefiFileFree = async () => {
				// Only the file of the name is asked about, hence a UUID nobody has: the TPM folder of a new machine is nobody's, and a
				// machine that has this name or UUID already is the define's to refuse.
				const owners = (
					await vm.firmwareHolders({ name: p.name, uuid: randomUUID() })
				).filter((owner) => owner !== p.name);
				if (owners.length > 0)
					throw new NeoError(
						"CONFLICT",
						`The UEFI file for a machine named ${p.name} belongs to a machine that is there (${owners.slice(0, 3).join(", ")}); choose another name`,
					);
			};
			let uefi = false;
			let defined = false;
			let defineTried = false;
			// the steps of the machine itself come after those of the images it needs
			const first = p.copies?.length ?? 0;
			let step = 0;
			let staging: string | null = null;

			try {
				// taken at once: it is in no file any longer than it has to be
				const firstUser =
					p.seed === "first"
						? FirstUserHandedOver.parse(
								JSON.parse(
									await takeHandedOver(
										ctx.dir ?? "",
										FIRST_USER_FILE,
										"the user of the new machine",
										undefined,
										ctx.signal,
									),
								),
							)
						: null;
				check();
				if (p.copies?.length) {
					await bringImages(ctx.host, p, ctx, left, (index, state) => {
						step = index;
						ctx.step(index, state);
					});
					check();
					await pause();
				}
				// ---- 1: the disk ----
				step = first;
				ctx.step(first, "running");
				const caps = await vm.capabilities();
				check();
				const diskBytes = p.diskGiB * GIB;
				const volume = `${p.name}-disk0.qcow2`;
				let extras: Parameters<typeof specFor>[4] = {};

				if (p.source.kind === "clone") {
					const src = p.source.from;
					ctx.progress(null, `Copying the disks of ${src}`);
					const source = await vm.get(src);
					if (!source)
						throw new NeoError(
							"NOT_FOUND",
							`The machine ${src} does not exist`,
						);
					if (source.state !== "stopped")
						throw new NeoError("CONFLICT", `Shut down ${src} before cloning`);
					uefi = source.firmware !== "bios";
					if (uefi) await assertUefiFileFree();
					const writable = source.disks.filter((d) => !d.readonly);
					if (writable.length === 0)
						throw new NeoError("INVALID", `${src} has no disk to copy`);
					const volumes: string[] = [];
					for (const [i, disk] of writable.entries()) {
						if (!isVmDiskPool(disk.pool) || !disk.volume)
							throw new NeoError(
								"INVALID",
								`The disk ${disk.target} of ${src} is not in the neod storage and cannot be copied`,
							);
						// The copy keeps the format the source's definition says (never what the file looks like: a guest writes the
						// content of a raw disk), and so does the clone's definition.
						const format = disk.format;
						if (format !== "qcow2" && format !== "raw")
							throw new NeoError(
								"INVALID",
								`The disk ${disk.target} of ${src} is neither raw nor qcow2 and cannot be copied`,
							);
						const target = `${p.name}-disk${i}.${format}`;
						const from = disk.volume;
						const fromPool = disk.pool;
						await make(target, () =>
							fromPool === pool
								? vm.cloneVolume(pool, from, target, format)
								: vm.convertVolume(
										{ pool: fromPool, volume: from, format },
										{ pool, volume: target, format },
									),
						);
						volumes.push(target);
						check();
					}
					// The server holds the source for the whole job, but it may have been restarted meanwhile, or someone used
					// virsh: a source that started while its disks were read gives a damaged copy.
					const after = await vm.get(src);
					if (!after || after.state !== "stopped")
						throw new NeoError(
							"CONFLICT",
							`${src} was started while it was being copied; try again with it shut down`,
						);
					// The source's NVRAM carries its boot entries over, as long as there is one to start from.
					let nvramTemplate: string | undefined;
					if (
						source.firmware !== "bios" &&
						source.managed &&
						boxesOf(p).length > 0
					)
						// the variables are a file of the other box, which this process cannot look at
						ctx.log(
							"boot entries were not copied (the source is on another box)",
						);
					else if (source.firmware !== "bios" && source.managed) {
						const path = `${NVRAM_DIR}/${src}_VARS.qcow2`;
						if (fileExists(path)) nvramTemplate = path;
						else
							ctx.log(
								"boot entries were not copied (the source has no UEFI variables yet)",
							);
					}
					extras = {
						clone: {
							firmware: source.firmware,
							tpm: source.tpm,
							nvramTemplate,
							disks: writable.map((d) => ({
								target: d.target,
								bus: d.bus as "virtio" | "sata" | "nvme",
								format:
									d.format === "raw" ? ("raw" as const) : ("qcow2" as const),
							})),
							volumes,
						},
					};
				}
				if (p.source.kind !== "clone") {
					uefi = !presetIsBios(p.preset, caps);
					if (uefi) await assertUefiFileFree();
				}
				if (p.source.kind === "import") {
					ctx.progress(null, "Converting the disk image");
					staging = await importImage(
						// the image is read where it lies: what is converted goes onto the machine's box, not into its library
						p.source.from ? vmOfJob(ctx.host, p.source.from) : vm,
						vm,
						runTool,
						ctx,
						p.source.image,
						pool,
						volume,
						diskBytes,
						make,
						(made) => left.mark({ kind: "volume", pool, name: made }, vm),
						{
							reserved: p.convertBytes ?? 0,
							free: deps.freeBytes ?? freeOn,
						},
						deps.stagingDir,
					);
				} else if (p.source.kind !== "clone") {
					ctx.progress(null, "Creating the disk");
					await make(volume, () =>
						vm.createVolume(pool, volume, diskBytes, "qcow2"),
					);
				}
				check();
				ctx.step(first, "done");
				await pause();

				// ---- 2: define ----
				step = first + 1;
				ctx.step(step, "running");
				ctx.progress(null, "Defining the machine");
				// an image that came from another box (or its NAS) is installed from the box's own library
				const input =
					p.source.kind === "iso" &&
					p.source.from &&
					p.source.from !== (p.box ?? "local")
						? {
								...p,
								source: {
									...p.source,
									image: {
										pool: "neo-iso" as const,
										volume: p.source.image.volume,
									},
								},
							}
						: p;
				const virtioWin =
					p.preset === "windows11" &&
					p.drivers !== false &&
					(await vm.volumes("neo-iso")).some((v) => v.name === VIRTIO_WIN_ISO);
				if (p.seed) {
					ctx.progress(null, "Making the CD for the first start");
					const self = { uuid: p.uuid, name: p.name };
					await makeSeed(
						seedName(p.uuid),
						p.seed === "identity"
							? identitySeed(self)
							: quietSeed({
									uuid: p.seedInstance ?? p.uuid,
									// a copy that stays who it is keeps the host name too
									name:
										p.seed === "quiet" && p.source.kind === "clone"
											? p.source.from
											: p.name,
								}),
					);
					if (firstUser)
						await makeSeed(seedName(p.uuid, true), firstSeed(self, firstUser));
					check();
				}
				// asked again right before the define: making the disks takes a while
				if (uefi) await assertUefiFileFree();
				left.note({ kind: "machine", name: p.name, uuid: p.uuid });
				defineTried = true;
				try {
					await vm.define(
						specFor(
							input as unknown as CreateMachineInput,
							caps,
							Date.now(),
							p.uuid,
							{
								...extras,
								virtioWin,
								...(p.seed
									? { seed: seedImage(p.uuid, p.seed === "first") }
									: {}),
							},
						),
					);
				} catch (error) {
					// The name was taken: that machine is someone else's.
					if (error instanceof NeoError && error.code === "CONFLICT")
						left.clear({ kind: "machine", name: p.name });
					throw error;
				}
				defined = true;
				// A clone starts from the source's variables, and from now on owns a copy: libvirt makes the NVRAM file at the
				// first start, and by then the source may be running (or gone). Done here, while the source is still held.
				if (extras.clone?.nvramTemplate) {
					ctx.progress(null, "Copying the boot entries");
					await vm.materializeNvram(p.name);
				}
				// What the machine looks like as the job leaves it. The server removes it later (if the job breaks and nothing else does) only
				// while it still looks like this; one that was changed is somebody's.
				await left.mark({ kind: "machine", name: p.name }, vm);
				ctx.step(step, "done");
				check();
				await pause();

				// ---- 3: start ----
				if (p.startAfter) {
					step = first + 2;
					ctx.step(step, "running");
					ctx.progress(null, "Starting the machine");
					await vm.power(p.name, "start");
					ctx.step(step, "done");
					check();
					await pause();
				}
				// All the work is done: nothing of this is left over, whatever happens to the process now (a kill before the status is written
				// must not make the finished machine look like a failed create).
				left.clear({ kind: "machine", name: p.name });
				for (const made of created)
					left.clear({ kind: "volume", pool, name: made });
				for (const made of seeds)
					left.clear({ kind: "volume", pool: "neo-iso", name: made });
				return { name: p.name, uuid: p.uuid };
			} catch (error) {
				if (!(error instanceof Cancelled)) ctx.step(step, "failed");
				ctx.progress(null, "Undoing what was done");
				const onBox = boxesOf(p).length > 0;
				// A define whose answer never came (the connection broke) may have made the machine: on another box it is looked for, and
				// it is only the job's when it has the UUID the job gave it.
				let machineThere = defined;
				if (!defined && defineTried && onBox)
					machineThere = await whileAway(() => vm.get(p.name), undoWait).then(
						(found) => found?.id === p.uuid,
						() => false,
					);
				const keep = async () => {
					const kept = await keepFirmware(
						helperOfJob(ctx.host, p.box),
						p.uuid,
						[p.name],
					);
					if (kept) ctx.log(keptText(p.name, "its box", kept));
				};
				await undo(
					vm,
					keep,
					p.name,
					pool,
					created,
					machineThere,
					undoWait,
					left,
					onBox,
				).catch((undoError: unknown) =>
					ctx.log(
						`could not undo everything: ${undoError instanceof Error ? undoError.message : "unknown error"}`,
					),
				);
				// deleting a machine leaves the files in its CD drives alone
				for (const file of seeds)
					await deleteVolumeWhenFree(vm, "neo-iso", file, undoWait, onBox).then(
						() => left.clear({ kind: "volume", pool: "neo-iso", name: file }),
						(undoError: unknown) =>
							ctx.log(
								`${file} could not be deleted: ${undoError instanceof Error ? undoError.message : "unknown error"}`,
							),
					);
				throw error;
			} finally {
				if (staging) rmSync(staging, { recursive: true, force: true });
			}
		},
	});
}

/**
 * Deletes in reverse what the job made: the whole machine when it is defined, else the volumes. On another box a box that is away is
 * waited for (its connection comes back by itself); what is still there when the wait is over stays in the job's list of leftovers.
 */
async function undo(
	vm: VmDriver,
	/** Copies the machine's UEFI and TPM files aside, before it is deleted with them; a failure leaves the machine. */
	keep: () => Promise<void>,
	name: string,
	pool: VmPoolName,
	created: string[],
	defined: boolean,
	wait: NonNullable<MachineCreateDeps["undoWait"]>,
	left: LeftoverNotes,
	onBox: boolean,
): Promise<void> {
	if (defined) {
		const remove = async () => {
			await keep();
			await vm.deleteMachine(name, { deleteDisks: true });
		};
		let gone = false;
		await (onBox ? whileAway(remove, wait) : remove()).catch(
			(error: unknown) => {
				goneIsDone(error);
				gone = true;
			},
		);
		left.clear({ kind: "machine", name });
		// (a delete that was found done may have left a disk behind: each one is tried below)
		if (!gone) {
			for (const volume of created)
				left.clear({ kind: "volume", pool, name: volume });
			return;
		}
	}
	let failure: unknown = null;
	for (const volume of [...created].reverse()) {
		try {
			await deleteVolumeWhenFree(vm, pool, volume, wait, onBox);
			left.clear({ kind: "volume", pool, name: volume });
		} catch (error) {
			failure ??= error;
		}
	}
	if (failure) throw failure;
}

/**
 * Deletes a volume of the job. libvirt refuses to delete one it is still building (`still being allocated`): a clone
 * whose `virsh` was killed with the job goes on in libvirtd, and the volume is there once it is done. So the delete is
 * tried again until libvirt lets go; a volume that is not there is done. On another box a box that is away is waited for too.
 */
async function deleteVolumeWhenFree(
	vm: VmDriver,
	pool: ImageRef["pool"] | VmPoolName,
	volume: string,
	wait: NonNullable<MachineCreateDeps["undoWait"]>,
	onBox = false,
): Promise<void> {
	// Elapsed time, not a count of rounds: with libvirtd hung every delete runs into its own time limit.
	const now = wait.now ?? Date.now;
	const until = now() + wait.maxMs;
	for (;;) {
		try {
			await vm.deleteVolume(pool, volume);
			return;
		} catch (error) {
			if (error instanceof NeoError && error.code === "NOT_FOUND") return;
			const building =
				error instanceof Error &&
				/still being|in use|busy/i.test(error.message);
			const away =
				onBox && error instanceof NeoError && error.code === "UNAVAILABLE";
			if (!(building || away) || now() >= until) throw error;
			await wait.sleep(wait.pollMs);
		}
	}
}

type Json = Record<string, unknown>;
/** The JSON `qemu-img info` printed; anything else is not an image we can use. */
export function parseInfo(text: string): Json {
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
			return parsed as Json;
	} catch {
		// falls through
	}
	throw new NeoError(
		"INVALID",
		"That image cannot be used: qemu-img could not describe it",
	);
}
const isJson = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * `qemu-img convert` follows every file an image names: a backing file, an external data file, the extents of a VMDK
 * descriptor. An image from the internet can name `/var/lib/neo/secret.key`, and the bytes of that file would end up in
 * the new disk, which the guest can read and send out. So the description of the image (`qemu-img info
 * --output=json -f <format>`, which reads the header and nothing it points at) must show an image that is one file,
 * or the image is refused before anything is converted.
 */
export function assertSelfContained(
	described: unknown,
	format: string,
	file: string,
): void {
	const refuse = (why: string): NeoError =>
		new NeoError("INVALID", `That image cannot be used: ${why}`);
	if (!isJson(described)) throw refuse("qemu-img could not describe it");
	if (described.format !== format) throw refuse(`it is not a ${format} image`);
	if (
		described["backing-filename"] !== undefined ||
		described["full-backing-filename"] !== undefined ||
		described["backing-filename-format"] !== undefined
	)
		throw refuse("it needs a backing file");
	if (described.encrypted === true) throw refuse("it is encrypted");
	// Every other file the image opens is a child node: only the image file itself may be there.
	if (Array.isArray(described.children))
		for (const child of described.children)
			if (!isJson(child) || child.name !== "file")
				throw refuse("it refers to other files");
	const specific = isJson(described["format-specific"])
		? described["format-specific"]
		: {};
	const data = isJson(specific.data) ? specific.data : {};
	if (data["data-file"] !== undefined)
		throw refuse("it keeps its data in another file");
	if (format === "vmdk") {
		if (!VMDK_SELF_CONTAINED.has(String(data["create-type"])))
			throw refuse("this VMDK layout keeps its data in other files");
		const extents = data.extents;
		if (!Array.isArray(extents) || extents.length !== 1)
			throw refuse("this VMDK has more than one part");
		const [extent] = extents;
		if (
			!isJson(extent) ||
			typeof extent.filename !== "string" ||
			resolve(extent.filename) !== resolve(file) ||
			(extent.format !== "" && extent.format !== "SPARSE")
		)
			throw refuse("this VMDK names another file");
	}
}

/**
 * Brings a disk image of the library into the pool of the new disk as qcow2, always through a staging directory owned by neo: the
 * bytes of the one file are copied out (`vol-download`), looked at (by neod itself, then by `qemu-img info`; refused if the image points
 * at other files), converted by `qemu-img` as neo (the format named, never guessed) and uploaded into a fresh volume.
 * libvirtd never runs `qemu-img` on an image of unknown origin: it runs as root and would read any file on the host.
 * Returns the staging directory (the caller removes it).
 */
async function importImage(
	/** The driver of the box the image lies on. */
	library: VmDriver,
	/** The driver of the box the disk is made on. */
	vm: VmDriver,
	runTool: RunTool,
	ctx: {
		id: string;
		signal: AbortSignal;
		progress(p: number | null, m: string): void;
	},
	image: ImageRef,
	pool: VmPoolName,
	volume: string,
	diskBytes: number,
	make: (volume: string, create: () => Promise<void>) => Promise<void>,
	/** Called when the volume holds the whole disk. */
	written: (volume: string) => Promise<void>,
	room: { reserved: number; free: (dir: string) => number },
	stagingRoot = process.env.NEO_STAGING_DIR ?? "/var/lib/neo/staging",
): Promise<string | null> {
	const info = (await library.volumes(image.pool)).find(
		(v) => v.name === image.volume,
	);
	if (!info) throw new NeoError("NOT_FOUND", `No image named ${image.volume}`);
	const xz = /\.xz$/i.test(image.volume);

	const dir = join(stagingRoot, ctx.id);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		const src = join(dir, "src");
		ctx.progress(null, "Copying the image to the staging area");
		await library.downloadVolume(image.pool, image.volume, src);
		let file = src;
		if (xz) {
			ctx.progress(null, "Decompressing the image");
			file = join(dir, "image");
			await runTool("xz", ["-dc", "--", src], {
				signal: ctx.signal,
				stdoutFile: file,
				maxOutputBytes: ISO_UPLOAD.MAX_BYTES,
				...DECOMPRESS_LIMITS,
			});
			rmSync(src, { force: true });
		}
		// neod reads the head itself before any tool opens the file. This look is the one that counts: the image may lie on a NAS, be older
		// than the check of the library, or have been changed since. An image that names another file ends here, and the format is
		// named to the tools from now on (never guessed by one of them).
		const format = qemuFormat((await readImageHead(file, image.volume)).format);
		const described: unknown = parseInfo(
			await runTool(
				"qemu-img",
				["info", "--output=json", "-f", format, "--", file],
				{ signal: ctx.signal, ...INFO_LIMITS },
			),
		);
		assertSelfContained(described, format, file);
		const virtual = Number((described as Json)["virtual-size"]);
		if (!Number.isSafeInteger(virtual) || virtual < 1)
			throw new NeoError("INVALID", "The image has no usable size");
		// The header claims the size, nobody has checked it: a claimed petabyte is refused before anything is converted.
		if (virtual > MAX_DISK_GIB * GIB)
			throw new NeoError(
				"INVALID",
				`That image is larger than ${MAX_DISK_GIB} GiB (it claims ${Math.ceil(virtual / GIB)} GiB)`,
			);
		ctx.progress(null, "Converting the image");
		const out = join(dir, "out.qcow2");
		const fileBytes = statSync(file).size;
		const maxFileBytes = convertLimit({
			virtualBytes: virtual,
			fileBytes,
			reserved: room.reserved,
			free: room.free(dir),
		});
		await runTool(
			"qemu-img",
			["convert", "-f", format, "-O", "qcow2", "--", file, out],
			{ signal: ctx.signal, ...CONVERT_LIMITS, maxFileBytes },
		).catch((error: unknown) => {
			if (!(error instanceof FileTooLarge)) throw error;
			throw new NeoError(
				"CONFLICT",
				`${image.volume} holds more than ${formatSize(maxFileBytes)}, which is what neod kept free for a file of ${formatSize(fileBytes)}. If you trust the image, convert it to an uncompressed QCOW2 file yourself and add that one`,
			);
		});
		rmSync(file, { force: true });
		// A bigger disk than the image is asked for: the header of our own file says so (no data is written).
		if (diskBytes > virtual)
			await runTool(
				"qemu-img",
				["resize", "-f", "qcow2", "--", out, String(diskBytes)],
				{ signal: ctx.signal, ...CONVERT_LIMITS },
			);
		ctx.progress(null, "Copying the disk into the storage");
		// The volume is a raw one of exactly the size of the file: libvirt writes nothing into it itself, so the upload
		// lands on zeros. A qcow2 volume made by libvirt has its metadata laid out across the full size, and a sparse
		// upload of a compact file over it keeps the old tables wherever the new file has holes.
		const size = statSync(out).size;
		await make(volume, () => vm.createVolume(pool, volume, size, "raw"));
		await vm.uploadVolume(pool, volume, out);
		await written(volume);
		return dir;
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

export const machineCreateJob = createMachineCreateJob();
