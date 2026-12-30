import {
	HELPER_OPS,
	type HelperArgs,
	type HelperOp,
	type HelperResult,
	isHelperOp,
	NeoError,
	QemuImgInfo,
	vmPoolDir,
} from "@neo/shared";
import { z } from "zod";
import { redact } from "../jobs/redact.js";
import { type AptDeps, createAptModule, defaultAptDeps } from "./apt.js";
import {
	type AutoUpdateDeps,
	createAutoUpdateModule,
	defaultAutoUpdateDeps,
} from "./autoupdate.js";
import { type BoxOpsDeps, createBoxModule } from "./box.js";
import {
	createDataDiskOpsModule,
	type DataDiskDeps,
	defaultDataDiskDeps,
} from "./data-disks.js";
import {
	createDiskModule,
	type DiskDeps,
	defaultDiskDeps,
} from "./disk-scan.js";
import {
	createDockerStoreModule,
	type DockerStoreDeps,
	defaultDockerStoreDeps,
} from "./docker-store.js";
import { createDriveKit } from "./drive-kit.js";
import {
	createDriveOpsModule,
	type DriveOpsDeps,
	defaultDriveOpsDeps,
} from "./drive-ops.js";
import {
	createDrivesModule,
	type DrivesDeps,
	defaultDrivesDeps,
} from "./drives.js";
import {
	createFirmwareModule,
	defaultFirmwareDeps,
	type FirmwareDeps,
} from "./firmware.js";
import { createHostPowerModule, type HostPowerDeps } from "./host-power.js";
import {
	createHostSettingsModule,
	type HostSettingsDeps,
} from "./host-settings.js";
import {
	createHwcheckModule,
	defaultHwcheckDeps,
	type HwcheckDeps,
} from "./hwcheck.js";
import { createJournalModule, type JournalDeps } from "./journal.js";
import { FIXED, LIMITS, runChild } from "./limits.js";
import {
	createMachineDiskFetchModule,
	defaultMachineDiskFetchDeps,
	type MachineDiskFetchDeps,
} from "./machine-disk-fetch.js";
import {
	createMemoryBindModule,
	defaultMemoryBindDeps,
	type MemoryBindDeps,
} from "./memory-bind.js";
import {
	createMountModule,
	defaultMountDeps,
	type MountDeps,
} from "./mounts.js";
import {
	createNeoSelfRestoreModule,
	defaultNeoSelfRestoreDeps,
	type NeoSelfRestoreDeps,
} from "./neo-self-restore.js";
import {
	createNeoUpdateModule,
	defaultNeoUpdateDeps,
	type NeoUpdateDeps,
} from "./neo-update.js";
import {
	createNotesBindModule,
	defaultNotesBindDeps,
	type NotesBindDeps,
} from "./notes-bind.js";
import { createOpGate } from "./op-gate.js";
import { openConfined, procResolveFd, type ResolveFd } from "./paths.js";
import {
	createPowerModule,
	defaultPowerDeps,
	type PowerDeps,
} from "./power.js";
import {
	createPrebootModule,
	defaultPrebootDeps,
	type PrebootDeps,
} from "./preboot.js";
import { createProcModule, defaultProcDeps, type ProcDeps } from "./proc.js";
import {
	createServiceRestartModule,
	type ServiceRestartDeps,
} from "./service-restart.js";
import {
	createShareFilesModule,
	defaultShareFilesDeps,
	type ShareFilesDeps,
} from "./share-files.js";
import {
	createSmartModule,
	defaultSmartDeps,
	type SmartDeps,
} from "./smart.js";
import {
	createSocketsModule,
	defaultSocketsDeps,
	type SocketsDeps,
} from "./sockets.js";
import {
	createLockoutModule,
	defaultLockoutDeps,
	type LockoutDeps,
} from "./statelock-lockout.js";
import {
	createUnlockTlsModule,
	defaultUnlockTlsDeps,
	type UnlockTlsDeps,
} from "./statelock-tls.js";
import {
	createSystemMoveEraseModule,
	defaultEraseDeps,
	type EraseDeps,
} from "./system-move-erase.js";
import {
	createTailscaleModule,
	defaultTailscaleDeps,
	type TailscaleDeps,
} from "./tailscale.js";
import { assertAnchored } from "./units.js";

/** What a child program gets: its argv, one inherited file descriptor (as child fd 3) and bounds. */
export interface ToolCall {
	file: string;
	args: string[];
	/** An open, already checked file; the child sees it as fd 3 (`/dev/fd/3`), so no path is opened a second time. */
	fd: number;
	timeoutMs: number;
	maxOutputBytes: number;
}
export type RunTool = (call: ToolCall) => Promise<string>;

/**
 * Runs a program with an argv (never a shell), a minimal environment, no input, a time limit (SIGKILL) and a cap on its
 * output. The program is always one of the two fixed paths of `FIXED`; the caller picks nothing else.
 */
export const runTool: RunTool = async (call) => {
	const out = await runChild({ ...call, label: "qemu-img" });
	if (out.code !== 0)
		throw new NeoError("INVALID", "qemu-img could not read that image");
	return out.stdout;
};

export interface OpsDeps {
	logRoot: string;
	imageRoot: string;
	version: () => string;
	runTool: RunTool;
	resolveFd: ResolveFd;
	/** The two programs of `qemu-img.info` (tests replace them with scripts). */
	prlimit: string;
	qemuImg: string;
	limits: typeof LIMITS;
	/** Where the NFS mount units go and where the mount points are (4.2a); tests use temporary directories. */
	mounts: MountDeps;
	/** The NVRAM and swtpm directories (4.3); tests use temporary ones. Default: libvirt's. */
	firmware?: FirmwareDeps;
	/** The bind mount of the Notes folder of a NAS share (same unit directory and mount root as `mounts`). */
	notesBind?: NotesBindDeps;
	memoryBind?: MemoryBindDeps;
	/** The apt units (Settings > Updates). Default: the installed units. */
	apt?: AptDeps;
	/** The host bundles of auto-update (`autoupdate.bundle.*`); tests use a temporary folder. */
	autoUpdate?: AutoUpdateDeps;
	/** neo's self-update (stage, apply, rollback); tests use temporary folders. */
	neoUpdate?: NeoUpdateDeps;
	/** `neo.self.restore` (restore of neo in place); tests use a temporary staging folder and stand-ins for systemd. */
	neoSelfRestore?: NeoSelfRestoreDeps;
	/** `proc.top` and `proc.sample` (the Processes tab); tests use a folder of fixtures for /proc. */
	proc?: ProcDeps;
	/** `proc.files` (who has files of a NAS share open); tests use a folder of fixtures for /proc. */
	shareFiles?: ShareFilesDeps;
	/** `proc.sockets` (which process holds a socket); tests use a folder of fixtures for /proc. */
	sockets?: SocketsDeps;
	/** `power.read` (the RAPL energy counters); tests use a temporary folder for /sys/class/powercap. */
	power?: PowerDeps;
	/** `system.reboot` and `system.poweroff`. Without it they refuse: only main.ts gives them the real systemd (`realHost`). */
	hostPower?: HostPowerDeps;
	/** `service.restart`; the same. */
	serviceRestart?: ServiceRestartDeps;
	/** `journal.read` and `journal.boots`; the same: no test reads the log of the computer it runs on. */
	journal?: JournalDeps;
	/** `box.release` and `box.terminal.set` (a box only); tests use temporary files. */
	box?: BoxOpsDeps;
	/** `tailscale.routes.set` (the routes the NUC advertises); tests use a stand-in for the CLI. */
	tailscale?: TailscaleDeps;
	/** `host.*` (time zone and automatic time); tests use a stand-in for the programs. */
	hostSettings?: HostSettingsDeps;
	/** `statelock.tls.sync` (the lock page's certificate); tests use temporary folders. */
	unlockTls?: UnlockTlsDeps;
	/** `statelock.lockout.check` (what would lock the owner out after a reboot); tests use temporary folders and a stand-in sshd. */
	lockout?: LockoutDeps;
	/** `preboot.status`, `preboot.attempts`, `preboot.refresh` (preboot disk encryption); tests use temporary files and stand-ins for the programs. */
	preboot?: PrebootDeps;
	/** `disk.scan` (the Disk app); tests replace the mount table, the probe and the walk. */
	disk?: DiskDeps;
	/** `disk.drives` (Disk > Drives); tests replace the programs, the files and the clock. */
	drives?: DrivesDeps;
	/** `drive.health` (drive health); tests replace systemd, the drives and the clock. */
	smart?: SmartDeps;
	/** `drive.mount`, `drive.unmount`, `drive.eject`, `drive.format`, `drive.partition` (Disk > Drives); tests replace the programs and the host. */
	driveOps?: DriveOpsDeps;
	dataDisks?: DataDiskDeps;
	/** `docker.store.*` (Docker's images on a data disk); tests replace systemd, Docker and the folders. */
	dockerStore?: DockerStoreDeps;
	/** `machine.disk.look`, `machine.disk.fetch` (a machine's disk outside neod's folders); tests replace libvirt's files. */
	machineDiskFetch?: MachineDiskFetchDeps;
	/** `system-move.erase-plan`, `system-move.erase-old` (the old system disk after a move); tests replace the programs, the record and the drives. */
	systemMoveErase?: EraseDeps;
	/** `hwcheck.*` and `smart.read` (the hardware check); tests replace systemd, the folder and the tools. */
	hwcheck?: HwcheckDeps;
}

export const defaultOpsDeps = (version: () => string): OpsDeps => ({
	logRoot: FIXED.logRoot,
	imageRoot: FIXED.imageRoot,
	version,
	runTool,
	resolveFd: procResolveFd,
	prlimit: FIXED.prlimit,
	qemuImg: FIXED.qemuImg,
	limits: LIMITS,
	mounts: defaultMountDeps(),
});

/**
 * What acts on the whole host and must never happen by accident, in a test above all: without these the operations refuse, and
 * nothing but the helper's own start (main.ts) adds them.
 */
export const realHost = (): Pick<
	OpsDeps,
	"hostPower" | "serviceRestart" | "journal"
> => ({
	journal: {},
	hostPower: {},
	serviceRestart: {},
});
const notTheRealHost = async (): Promise<never> => {
	throw new NeoError("UNAVAILABLE", "This helper does not act on the host");
};

/**
 * What the protocol gives an operation besides its arguments: a signal that ends a long operation (`disk.scan`). It aborts
 * when the client sends a `stop` line, when the client's connection closes and when the operation's own timer runs out.
 */
export interface OpContext {
	signal: AbortSignal;
	/**
	 * Tells the client how far a long operation is (only an operation with a `progress` schema in `HELPER_OPS` uses it). The protocol
	 * checks the value against that schema, sends at most one line per `HELPER_PROGRESS_MIN_INTERVAL_MS` and drops the rest.
	 */
	progress?: (progress: unknown) => void;
}

export type Handlers = {
	[O in HelperOp]: (
		args: HelperArgs<O>,
		ctx?: OpContext,
	) => Promise<HelperResult<O>>;
};

/**
 * An operation module (R-B2 hook): the operations it answers and the unit names it may write. Every module is added
 * through `registerOps`, so the full list of operations and of unit names is in one place.
 */
export interface OpsModule {
	ops: Partial<Handlers>;
	/** Anchored patterns of the unit files this module may write under /etc/systemd/system (none for read-only modules). */
	unitNames: RegExp[];
}

/** Adds a module's operations to `target`. An operation outside `HELPER_OPS` or one that is already answered is a bug. */
export function registerOps(
	target: Partial<Handlers>,
	module: OpsModule,
): void {
	assertAnchored(module.unitNames);
	for (const op of Object.keys(module.ops)) {
		if (!isHelperOp(op)) throw new Error(`operation not in HELPER_OPS: ${op}`);
		if (target[op] !== undefined)
			throw new Error(`operation registered twice: ${op}`);
		(target as Record<string, unknown>)[op] = module.ops[op];
	}
}

/** Every operation of `HELPER_OPS` has a handler, or the helper does not start. */
function complete(handlers: Partial<Handlers>): Handlers {
	for (const op of Object.keys(HELPER_OPS))
		if (handlers[op as HelperOp] === undefined)
			throw new Error(`no handler for operation ${op}`);
	return handlers as Handlers;
}

const STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
// Control characters other than tab become spaces: the answer is plain text for a monospace view.
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/g;

/** The last `want` lines of the last window of a log, redacted, with every line bounded. */
export function tailOf(
	text: string,
	windowCut: boolean,
	want: number,
	maxChars: number,
): { lines: string[]; truncated: boolean } {
	let lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	// The window starts in the middle of a line.
	if (windowCut) lines.shift();
	if (windowCut) {
		// A key block that began before the window: its body would show without the BEGIN line the redactor needs.
		const end = lines.findIndex((l) => PEM_END.test(l));
		const begin = lines.findIndex((l) => PEM_BEGIN.test(l));
		if (end !== -1 && (begin === -1 || end < begin))
			lines = lines.slice(end + 1);
	}
	lines = redact(lines.join("\n")).split("\n");
	const truncated = windowCut || lines.length > want;
	return {
		lines: lines
			.slice(-want)
			.map((l) => l.replace(CONTROL, " ").trimEnd().slice(0, maxChars)),
		truncated,
	};
}

const RawInfo = z.looseObject({
	"virtual-size": z.number().int().nonnegative(),
	"actual-size": z.number().int().nonnegative().optional(),
	"backing-filename": z.string().optional(),
	snapshots: z
		.array(
			z.looseObject({
				name: z.string(),
				"vm-state-size": z.number().int().nonnegative().optional(),
				"date-sec": z.number().int().nonnegative().optional(),
			}),
		)
		.optional(),
});

const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb]);

/** `atStart` gets what a module does once when the helper starts, before it answers anything of that module. */
export function createOps(
	deps: OpsDeps,
	atStart: (() => Promise<void>)[] = [],
): Handlers {
	const gate = createOpGate();
	const handlers: Partial<Handlers> = {
		async "helper.ping"() {
			return {
				version: deps.version(),
				startedAt: STARTED_AT,
				atWork: gate.atWork().slice(0, 100),
			};
		},

		async "qemu.log.tail"(args) {
			const { handle, size } = await openConfined(
				deps.logRoot,
				args.domain,
				".log",
				deps.resolveFd,
			);
			try {
				const window = Math.min(size, deps.limits.logWindowBytes);
				const start = size - window;
				const buffer = Buffer.alloc(window);
				let read = 0;
				while (read < window) {
					const { bytesRead } = await handle.read(
						buffer,
						read,
						window - read,
						start + read,
					);
					if (bytesRead === 0) break;
					read += bytesRead;
				}
				return tailOf(
					buffer.subarray(0, read).toString("utf8"),
					start > 0,
					args.lines,
					deps.limits.logLineChars,
				);
			} finally {
				await handle.close().catch(() => {});
			}
		},

		async "qemu-img.info"(args) {
			const { handle } = await openConfined(
				args.pool === "neo-vms" ? deps.imageRoot : vmPoolDir(args.pool),
				args.volume,
				"",
				deps.resolveFd,
			);
			try {
				// qemu-img is told the format (-f), picked here from the first four bytes, so it probes nothing itself. Those bytes are
				// the guest's on a raw disk: a raw disk that holds a qcow2 header is described as qcow2. That is safe because
				// `qemu-img info` opens no backing file and, since QEMU 9.1 (the fix of CVE-2024-4467), no external data file either
				// (it opens the image without I/O); Debian 13 has QEMU 10.0. The answer describes that header and reads nothing it names.
				const magic = Buffer.alloc(4);
				await handle.read(magic, 0, 4, 0);
				const format = magic.equals(QCOW2_MAGIC) ? "qcow2" : "raw";
				const out = await deps.runTool({
					file: deps.prlimit,
					args: [
						`--as=${deps.limits.qemuImgAddressSpaceBytes}`,
						`--cpu=${deps.limits.qemuImgCpuSeconds}`,
						"--",
						deps.qemuImg,
						"info",
						"-U",
						"--output=json",
						"-f",
						format,
						"/dev/fd/3",
					],
					fd: handle.fd,
					timeoutMs: deps.limits.qemuImgTimeoutMs,
					maxOutputBytes: deps.limits.qemuImgMaxOutputBytes,
				});
				let json: unknown;
				try {
					json = JSON.parse(out);
				} catch {
					throw new NeoError("INVALID", "qemu-img gave no readable answer");
				}
				const raw = RawInfo.safeParse(json);
				if (!raw.success)
					throw new NeoError("INVALID", "qemu-img gave no readable answer");
				const info = raw.data;
				return QemuImgInfo.parse({
					format,
					virtualSize: info["virtual-size"],
					actualSize: info["actual-size"] ?? 0,
					backing: info["backing-filename"] !== undefined,
					snapshots: (info.snapshots ?? []).slice(0, 1000).map((s) => ({
						name: s.name.replace(CONTROL, " ").slice(0, 200),
						vmStateSize: s["vm-state-size"] ?? 0,
						createdAt: (s["date-sec"] ?? 0) * 1000,
					})),
				});
			} finally {
				await handle.close().catch(() => {});
			}
		},
	};
	// Modules: each adds its operations (and names the unit files it may write) through one call.
	registerOps(handlers, createMountModule(deps.mounts));
	registerOps(
		handlers,
		createNotesBindModule(
			deps.notesBind ?? {
				...defaultNotesBindDeps(),
				unitDir: deps.mounts.unitDir,
				persistDir: deps.mounts.persistDir,
				mountRoot: deps.mounts.mountRoot,
				run: deps.mounts.run,
				systemctl: deps.mounts.systemctl,
			},
		),
	);
	registerOps(
		handlers,
		createMemoryBindModule(
			deps.memoryBind ?? {
				...defaultMemoryBindDeps(),
				unitDir: deps.mounts.unitDir,
				persistDir: deps.mounts.persistDir,
				mountRoot: deps.mounts.mountRoot,
				run: deps.mounts.run,
				systemctl: deps.mounts.systemctl,
			},
		),
	);
	registerOps(
		handlers,
		createFirmwareModule(deps.firmware ?? defaultFirmwareDeps()),
	);
	registerOps(handlers, createAptModule(deps.apt ?? defaultAptDeps()));
	registerOps(
		handlers,
		createAutoUpdateModule(deps.autoUpdate ?? defaultAutoUpdateDeps()),
	);
	registerOps(
		handlers,
		createNeoUpdateModule(deps.neoUpdate ?? defaultNeoUpdateDeps()),
	);
	registerOps(
		handlers,
		createNeoSelfRestoreModule(
			deps.neoSelfRestore ?? defaultNeoSelfRestoreDeps(),
		),
	);
	registerOps(handlers, createProcModule(deps.proc ?? defaultProcDeps()));
	registerOps(
		handlers,
		createShareFilesModule(deps.shareFiles ?? defaultShareFilesDeps()),
	);
	registerOps(
		handlers,
		createSocketsModule(deps.sockets ?? defaultSocketsDeps()),
	);
	registerOps(handlers, createPowerModule(deps.power ?? defaultPowerDeps()));
	registerOps(handlers, createBoxModule(deps.box ?? {}));
	registerOps(
		handlers,
		createTailscaleModule(deps.tailscale ?? defaultTailscaleDeps()),
	);
	registerOps(
		handlers,
		createHostSettingsModule({ gate, ...deps.hostSettings }),
	);
	registerOps(
		handlers,
		createHostPowerModule({
			gate,
			...(deps.hostPower ?? { run: notTheRealHost }),
		}),
	);
	registerOps(
		handlers,
		createServiceRestartModule({
			gate,
			...(deps.serviceRestart ?? { run: notTheRealHost }),
		}),
	);
	registerOps(
		handlers,
		createJournalModule(deps.journal ?? { run: notTheRealHost }),
	);
	registerOps(
		handlers,
		createUnlockTlsModule(deps.unlockTls ?? defaultUnlockTlsDeps()),
	);
	registerOps(
		handlers,
		createLockoutModule(deps.lockout ?? defaultLockoutDeps()),
	);
	registerOps(
		handlers,
		createPrebootModule(deps.preboot ?? defaultPrebootDeps()),
	);
	registerOps(handlers, createDiskModule(deps.disk ?? defaultDiskDeps()));
	registerOps(handlers, createDrivesModule(deps.drives ?? defaultDrivesDeps()));
	const driveDeps = deps.driveOps ?? defaultDriveOpsDeps();
	const dataDiskDeps = deps.dataDisks ?? defaultDataDiskDeps();
	const busyDrives = new Set<string>();
	registerOps(
		handlers,
		createDriveOpsModule(driveDeps, createDriveKit(driveDeps, busyDrives)),
	);
	const dataDiskKit = createDriveKit(dataDiskDeps, busyDrives);
	registerOps(
		handlers,
		createMachineDiskFetchModule(
			dataDiskKit,
			deps.machineDiskFetch ??
				defaultMachineDiskFetchDeps(dataDiskDeps.hostBusy),
		),
	);
	const dataDisks = createDataDiskOpsModule(dataDiskDeps, dataDiskKit);
	registerOps(handlers, dataDisks);
	registerOps(
		handlers,
		createDockerStoreModule(
			dataDiskKit,
			deps.dockerStore ?? defaultDockerStoreDeps(dataDisks.diskAt),
		),
	);
	atStart.push(dataDisks.atStart);
	registerOps(
		handlers,
		createSystemMoveEraseModule(deps.systemMoveErase ?? defaultEraseDeps()),
	);
	registerOps(
		handlers,
		createHwcheckModule(deps.hwcheck ?? defaultHwcheckDeps()),
	);
	registerOps(
		handlers,
		createSmartModule(deps.smart ?? defaultSmartDeps(deps.drives)),
	);
	return gate.watch(complete(handlers));
}

/** Runs one operation: args are parsed by the operation's own schema first. */
export async function runOp(
	handlers: Handlers,
	op: HelperOp,
	rawArgs: unknown,
	ctx?: OpContext,
): Promise<{ args: unknown; result: unknown }> {
	const schemas = HELPER_OPS[op];
	const parsed = schemas.args.safeParse(rawArgs ?? {});
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			parsed.error.issues
				.map((i) => `${i.path.join(".") || "args"}: ${i.message}`)
				.join("; ")
				.slice(0, LIMITS.errorMessageChars),
		);
	const handler = handlers[op] as (
		args: unknown,
		ctx?: OpContext,
	) => Promise<unknown>;
	const result = await handler(parsed.data, ctx);
	return { args: parsed.data, result: schemas.result.parse(result) };
}
