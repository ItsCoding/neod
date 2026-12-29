import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type DataSlot,
	DISK_FILE_THERE,
	type DiskScanProgress,
	type DiskScanResult,
	type DockerPlace,
	type DockerStoreCopyProgress,
	HELPER_OPS,
	isHelperSafeRoute,
	type JournalReadArgs,
	type MachineDiskFetchArgs,
	NeoError,
	type NfsMountSpec,
	type NfsMountState,
	type PowerReadResult,
	type ProcessRow,
	type ProcTopResult,
	poolOfPlace,
	type QemuImgInfo,
} from "@neo/shared";
import type { HelperClient } from "../ports.js";
import {
	createMockApt,
	type MockApt,
	type MockAptOptions,
	mockAptCheckLog,
} from "./apt.js";
import { type MockDataDiskTroubles, readMockDataDisks } from "./data-disks.js";
import { type MockDiskMount, mockDiskScan, SECOND_BOX_MOUNTS } from "./disk.js";
import {
	type MockDriveScenario,
	mockDriveReading,
	mockDriveScenario,
} from "./disk-use.js";
import { createMockDockerStore } from "./docker-store.js";
import {
	createMockDriveHost,
	type MockSystemMoveMode,
	mockBlankDiskFlag,
	mockDriveFormats,
	mockDrivesFlag,
	mockEncryptedFlag,
	mockSystemMoveMode,
} from "./drives.js";
import { createMockHwcheck, type MockHwcheckOptions } from "./hwcheck.js";
import { createMockJournal } from "./journal.js";
import type { MockOpsEvent } from "./ops-facts.js";
import {
	createMockPreboot,
	type MockEncryptionMode,
	type MockPreboot,
	mockEncryptionMode,
} from "./preboot.js";
import {
	createProcessScenario,
	type ProcessScenario,
} from "./process-scenario.js";
import {
	createMockAdvertisedRoutes,
	type MockAdvertisedRoutes,
} from "./tailscale.js";
import { createMockHostSettings, type MockHostSettings } from "./time.js";
import type { MockVm } from "./vm.js";

export interface MockHelperOptions {
	/** The machines whose disks `machine.disk.look` and `machine.disk.fetch` work on; without them there is no machine. */
	vm?: Pick<MockVm, "diskFacts" | "hostFiles" | "putVolume" | "volumes">;
	/** Machines whose QEMU log exists. Default: the three of the click dummy. */
	machines?: string[];
	/** Volumes of the machine pool by name. Default: `<machine>-disk0.qcow2` of each machine above. */
	volumes?: Record<string, QemuImgInfo>;
	/** `false` makes `available()` false and every call UNAVAILABLE (a host without the helper). */
	running?: boolean;
	/** Told of a restart of a service or of the host, so that the mock facts (`createMockServices`) show a new start. */
	onOps?: (event: MockOpsEvent) => void;
	/** The clock of `since` in mount status (tests). */
	now?: () => number;
	/** The script of the process overview; the mock host gives the one its NFS tables come from. */
	processes?: ProcessScenario;
	/**
	 * Where the mock makes a share's folder (`mount.write` creates `<mountRoot>/<name>`, `mount.remove` deletes it), so
	 * the storage service can browse and write there like on a real mount. Default: no folders are made.
	 */
	mountRoot?: string;
	/** With `mountRoot`: put a few folders and small image files in a new share (for the click dummy and e2e). */
	seed?: boolean;
	/** The scripted apt units (Settings > Updates). */
	apt?: MockAptOptions;
	/** The scripted hardware check (`hwcheck.*`, `smart.read`). */
	hwcheck?: MockHwcheckOptions;
	/**
	 * How long a `disk.scan` takes, in ms, with progress reports on the way (a few steps) and a `stop` ending it early. Default: the
	 * `NEO_MOCK_DISK_SCAN_MS` of the environment, else 0 (answers at once, reports nothing). The e2e specs of the Disk app set it.
	 */
	diskScanMs?: number;
	/** `true`: the USB stick of the mock host is plugged in (`disk.drives`). Default: the `NEO_MOCK_DRIVES=usb` flag of the environment. */
	usbStick?: boolean;
	/** `true`: this is the helper of the mock second box, with its own one drive. */
	secondBox?: boolean;
	/** What the drives say (`drive.health`). Default: the `NEO_MOCK_DRIVE_HEALTH` of the environment, else `healthy`. */
	driveHealth?: MockDriveScenario;
	/** How long each step of a data disk job takes, in ms (default 300). */
	dataStepMs?: number;
	/** The system of the mock host is encrypted. Default: the `NEO_MOCK_DRIVES=encrypted` flag of the environment. */
	encryptedSystem?: boolean;
	/** How long a `drive.health` takes, in ms (default 500). */
	driveHealthMs?: number;
	/** Where a mounted drive's folder is made (`drive.mount`); default: no folder is made (the mount point is only a name). */
	mediaRoot?: string;
	/** What is wrong with the data disks now. Default: what the file `NEO_MOCK_DATA_DISKS` says. */
	dataTroubles?: () => MockDataDiskTroubles;
	/** The file systems the mock can make (default: the `NEO_MOCK_DRIVES=ext4only` flag says ext4 only, else all three). */
	driveFormats?: ("ext4" | "exfat" | "vfat")[];
	/** A system move of the mock host: a second internal disk and the record of the move (`disk.drives`). Default: the `NEO_MOCK_SYSTEM_MOVE` flag of the environment, else none. */
	systemMove?: MockSystemMoveMode;
	/** How long each step of the mock erase of the old system disk takes (default 400 ms). */
	eraseStepMs?: number;
	/** Preboot disk encryption of the mock host (`preboot.status`). Default: the `NEO_MOCK_ENCRYPTION` flag of the environment, else none. */
	encryption?: MockEncryptionMode;
	/** Where `tailscale.routes.set` keeps the routes the NUC advertises (the mock Tailscale reports them). Default: a store of its own. */
	tailscaleRoutes?: MockAdvertisedRoutes;
	/** The clock, zone and name the `host.*` operations change (the mock time driver reads them). Default: a state of its own. */
	hostSettings?: MockHostSettings;
}

/** `<root>/<name>`, and with `seed` a few folders and small image files (once). */
function makeFolder(root: string, name: string, seed = false): void {
	const dir = join(root, name);
	if (existsSync(dir)) return;
	mkdirSync(dir, { recursive: true });
	if (!seed || name.startsWith("neotest")) return;
	mkdirSync(join(dir, "isos", "linux"), { recursive: true });
	mkdirSync(join(dir, "backups"), { recursive: true });
	writeFileSync(join(dir, "isos", "debian-13.1.0-amd64-netinst.iso"), "iso");
	writeFileSync(
		join(dir, "isos", "linux", "ubuntu-24.04-live-server.iso"),
		"iso",
	);
	writeFileSync(join(dir, "isos", "linux", "alpine-3.22-x86_64.iso"), "iso");
}

const GIB = 2 ** 30;
const MACHINES = ["dev-debian-01", "win11-desktop", "haos"];

type MockProc = Omit<ProcessRow, "cpuPct"> & { cpu: number };
const MIB = 2 ** 20;

/** The processes the mock host "runs": a mix of units, containers (by their 12-character id), VMs and kernel threads. */
const MOCK_PROCESSES: MockProc[] = [
	{
		pid: 1,
		user: "root",
		name: "systemd",
		command: "/sbin/init",
		cpu: 0.4,
		rssBytes: 14 * MIB,
		scope: { kind: "unit", name: "init.scope" },
	},
	{
		pid: 812,
		user: "neo",
		name: "node",
		command: "/opt/neo/node/bin/node /opt/neo/current/app/dist/main.js",
		cpu: 7.5,
		rssBytes: 212 * MIB,
		scope: { kind: "unit", name: "neo.service" },
	},
	{
		pid: 1420,
		user: "root",
		name: "qemu-system-x86",
		command:
			"/usr/bin/qemu-system-x86_64 -name guest=dev-debian-01,debug-threads=on -machine pc-q35-9.2,accel=kvm -m 8192",
		cpu: 38.2,
		rssBytes: 4200 * MIB,
		scope: { kind: "vm", name: "dev-debian-01" },
	},
	{
		pid: 1533,
		user: "root",
		name: "qemu-system-x86",
		command:
			"/usr/bin/qemu-system-x86_64 -name guest=win11-desktop,debug-threads=on -machine pc-q35-9.2,accel=kvm -m 12288",
		cpu: 61.9,
		rssBytes: 9100 * MIB,
		scope: { kind: "vm", name: "win11-desktop" },
	},
	{
		pid: 2210,
		user: "root",
		name: "dockerd",
		command:
			"/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock",
		cpu: 1.8,
		rssBytes: 140 * MIB,
		scope: { kind: "unit", name: "docker.service" },
	},
	{
		pid: 3301,
		user: "70",
		name: "postgres",
		command: "postgres -c config_file=/etc/postgresql/postgresql.conf",
		cpu: 12.6,
		rssBytes: 310 * MIB,
		scope: { kind: "container", name: "3f9a1c0be712" },
	},
	{
		pid: 3355,
		user: "1000",
		name: "gitea",
		command: "/usr/local/bin/gitea web --password=[redacted]",
		cpu: 3.1,
		rssBytes: 180 * MIB,
		scope: { kind: "container", name: "a1b2c3d4e5f6" },
	},
	{
		pid: 4101,
		user: "caddy",
		name: "caddy",
		command: "/opt/neo/caddy/caddy run --config /run/neo-caddy/caddy.json",
		cpu: 0.9,
		rssBytes: 60 * MIB,
		scope: { kind: "unit", name: "neo-caddy.service" },
	},
	{
		pid: 5120,
		user: "user",
		name: "tmux: server",
		command: "tmux new-session -A -s neo",
		cpu: 0.1,
		rssBytes: 9 * MIB,
		scope: { kind: "user", name: "user-1000.slice" },
	},
	{
		pid: 6001,
		user: "root",
		name: "kworker/0:1",
		command: "[kworker/0:1]",
		cpu: 0.6,
		rssBytes: 0,
		scope: { kind: "host", name: "host" },
	},
	{
		pid: 6002,
		user: "root",
		name: "tailscaled",
		command: "/usr/sbin/tailscaled --state=/var/lib/tailscale/tailscaled.state",
		cpu: 0.7,
		rssBytes: 55 * MIB,
		scope: { kind: "unit", name: "tailscaled.service" },
	},
	{
		pid: 6003,
		user: "root",
		name: "cloudflared",
		command: "/opt/neo/cloudflared/cloudflared tunnel run --token [redacted]",
		cpu: 0.5,
		rssBytes: 48 * MIB,
		scope: { kind: "unit", name: "neo-cloudflared.service" },
	},
];

/** `proc.top` of the mock: the list above with a small movement over time, ranked and cut like the real answer. */
function mockProcTop(
	args: { sort: "cpu" | "mem"; limit: number },
	now: number,
): ProcTopResult {
	const step = Math.floor(now / 3000);
	const rows: ProcessRow[] = MOCK_PROCESSES.map(({ cpu, ...row }, i) => ({
		...row,
		// +-25 percent, different for every process and for every sample
		cpuPct:
			Math.round(cpu * (0.75 + (((step * 7 + i * 13) % 11) / 10) * 0.5) * 10) /
			10,
	}));
	rows.sort((a, b) =>
		args.sort === "cpu"
			? b.cpuPct - a.cpuPct || a.pid - b.pid
			: b.rssBytes - a.rssBytes || a.pid - b.pid,
	);
	return {
		sort: args.sort,
		sampledAt: now,
		windowMs: 400,
		cpuCount: 8,
		memTotalBytes: 32 * GIB,
		totalProcesses: MOCK_PROCESSES.length,
		truncated: false,
		processes: rows.slice(0, args.limit),
	};
}

/** The value an Intel RAPL counter wraps at (`max_energy_range_uj` of a typical package). */
const MOCK_RAPL_RANGE_UJ = 65_532_610_987;

/**
 * `power.read` of the mock: a package of about 14 W and its cores of about 9 W, each with a slow wave on top (the power never
 * goes below 11 W and 7 W, so the counters only rise) and wrapping at the range like the real counter.
 */
function mockPowerRead(now: number): PowerReadResult {
	const seconds = now / 1000;
	const counter = (baseW: number, waveW: number, periodS: number): number => {
		const omega = (2 * Math.PI) / periodS;
		const joules =
			baseW * seconds + (waveW / omega) * (1 - Math.cos(omega * seconds));
		return Math.floor(joules * 1e6) % MOCK_RAPL_RANGE_UJ;
	};
	return {
		domains: [
			{
				name: "package-0",
				energyUj: counter(14, 3, 90),
				rangeUj: MOCK_RAPL_RANGE_UJ,
			},
			{
				name: "core",
				energyUj: counter(9, 2, 60),
				rangeUj: MOCK_RAPL_RANGE_UJ,
			},
		],
	};
}

const logOf = (name: string): string[] => [
	`2026-10-25 18:40:01.120+0000: starting up libvirt version: 11.3.0, package: 11.3.0-3, qemu version: 10.0.2, hostname: neo-host`,
	`LC_ALL=C PATH=/usr/sbin:/usr/bin HOME=/var/lib/libvirt/qemu/domain-1-${name} /usr/bin/qemu-system-x86_64 -name guest=${name},debug-threads=on`,
	"char device redirected to /dev/pts/3 (label charserial0)",
	`2026-10-25 18:40:09.884+0000: shutting down, reason=shutdown`,
];

const imageOf = (): QemuImgInfo => ({
	format: "qcow2",
	virtualSize: 64 * GIB,
	actualSize: 21 * GIB,
	backing: false,
	snapshots: [
		{
			name: "before-docker",
			vmStateSize: 0,
			createdAt: Date.UTC(2026, 9, 12, 9, 0, 0),
		},
		{
			name: "pre-upgrade",
			vmStateSize: 2 * GIB,
			createdAt: Date.UTC(2026, 10, 3, 9, 0, 0),
		},
	],
});

/** The NFS shares the mock holds: what `mount.write` stored, and the state a test or the click dummy wants it to show. */
export interface MockMount {
	spec: NfsMountSpec;
	state: NfsMountState;
	message: string | null;
	since: number | null;
	/** The automount is active: an `unmounted` share mounts on first use. `setMountState` leaves it as it is. */
	armed: boolean;
}

/** The mock helper, with a hand on its mounts for tests (the real one needs a server to be stalled). */
export interface MockHelper extends HelperClient {
	/** Makes `status` of a written share answer `state` (stalled, failed, ...) until it is started or stopped. */
	setMountState(name: string, state: NfsMountState, message?: string): void;
	mounts(): MockMount[];
	/** The share whose Notes folder is bound onto the Notes path now (`notes.bind.start`), or null. */
	notesBind(): string | null;
	/** The next `notes.bind.start` fails with this error (a share that does not mount); null clears it. */
	failNotesBind(error: NeoError | null): void;
	/** The UEFI and TPM state the mock holds for a machine (by uuid), as `vm.firmware.read` returns it. */
	setFirmware(uuid: string, state: MockFirmware | null): void;
	firmware(uuid: string): MockFirmware | null;
	/** Every `vm.firmware.*` call so far, in order. */
	firmwareCalls(): {
		op: "read" | "stage" | "commit" | "revert" | "keep";
		uuid: string;
	}[];
	/** The next call of this step fails (the restore tests use it to prove a rollback). */
	failFirmware(step: "stage" | "commit" | "revert" | null): void;
	/** The scripted apt units and the reboot counter (see `MockApt`). */
	apt: MockApt;
}

/** What the mock helper keeps per machine: the NVRAM and the TPM files, base64 like the wire format. */
export interface MockFirmware {
	nvram: string | null;
	tpm: { name: string; data: string }[] | null;
}

/** A helper with fixture answers: the same shapes and refusals as the real one, no sockets. */
export function createMockHelper(opts: MockHelperOptions = {}): HelperClient {
	return createMockHelperHandle(opts);
}

/** The same mock, with the hand on its mounts (`setMountState`, `mounts`) that tests of the storage service use. */
export function createMockHelperHandle(
	opts: MockHelperOptions = {},
): MockHelper {
	const machines = opts.machines ?? MACHINES;
	const volumes =
		opts.volumes ??
		Object.fromEntries(machines.map((m) => [`${m}-disk0.qcow2`, imageOf()]));
	const running = opts.running ?? true;
	const shares = new Map<string, MockMount>();
	let bound: string | null = null;
	let bindFailure: NeoError | null = null;
	const tailscaleRoutes = opts.tailscaleRoutes ?? createMockAdvertisedRoutes();
	const hostSettings = opts.hostSettings ?? createMockHostSettings();
	const driveScenario =
		opts.driveHealth ?? mockDriveScenario(process.env.NEO_MOCK_DRIVE_HEALTH);
	const driveHealthMs = opts.driveHealthMs ?? 500;
	const driveHost = createMockDriveHost({
		secondBox: opts.secondBox,
		usb: opts.usbStick ?? mockDrivesFlag(process.env.NEO_MOCK_DRIVES),
		blankDisk: mockBlankDiskFlag(process.env.NEO_MOCK_DRIVES),
		encrypted:
			opts.encryptedSystem ?? mockEncryptedFlag(process.env.NEO_MOCK_DRIVES),
		...(opts.dataStepMs !== undefined ? { dataStepMs: opts.dataStepMs } : {}),
		dataTroubles:
			opts.dataTroubles ??
			(() => readMockDataDisks(process.env.NEO_MOCK_DATA_DISKS)),
		formats: opts.driveFormats ?? mockDriveFormats(process.env.NEO_MOCK_DRIVES),
		systemMove:
			opts.systemMove ?? mockSystemMoveMode(process.env.NEO_MOCK_SYSTEM_MOVE),
		...(opts.eraseStepMs !== undefined
			? { eraseStepMs: opts.eraseStepMs }
			: {}),
		...(opts.mediaRoot
			? {
					mediaRoot: "/media/neo",
					makeFolder: (path: string) =>
						mkdirSync(
							join(opts.mediaRoot as string, path.slice("/media/neo".length)),
							{
								recursive: true,
							},
						),
					removeFolder: (path: string) =>
						rmSync(
							join(opts.mediaRoot as string, path.slice("/media/neo".length)),
							{
								recursive: true,
								force: true,
							},
						),
				}
			: {}),
	});
	const dockerStore = createMockDockerStore({
		disks: () => driveHost.data.status(),
		stepMs: opts.dataStepMs ?? 300,
	});
	const now = opts.now ?? Date.now;
	const processes = opts.processes ?? createProcessScenario(now);
	const mountCall = (op: string, data: unknown): unknown => {
		const share = (name: string) => {
			const found = shares.get(name);
			if (!found) throw new NeoError("NOT_FOUND", "That share is not set up");
			return found;
		};
		if (op === "mount.write") {
			const { spec } = data as { spec: NfsMountSpec };
			const old = shares.get(spec.name);
			if (opts.mountRoot) makeFolder(opts.mountRoot, spec.name, opts.seed);
			shares.set(spec.name, {
				spec,
				// like the real helper: writing the units enables the automount
				armed: true,
				state: old?.state ?? "unmounted",
				message: old?.message ?? null,
				since: old?.since ?? null,
			});
			return { ok: true };
		}
		if (op === "mount.list") return [...shares.values()].map((s) => s.spec);
		const { name } = data as { name: string };
		if (op === "mount.remove") {
			shares.delete(name);
			// The names passed the schema: lower-case letters and digits, so this cannot leave the mock root.
			if (opts.mountRoot)
				rmSync(join(opts.mountRoot, name), { recursive: true, force: true });
			return { ok: true };
		}
		if (op === "mount.start") {
			const s = share(name);
			s.armed = true;
			s.state = "mounted";
			s.message = null;
			s.since = now();
			return { ok: true };
		}
		if (op === "mount.stop") {
			const s = share(name);
			s.armed = false;
			s.state = "unmounted";
			s.message = null;
			s.since = now();
			return { ok: true };
		}
		const s = shares.get(name);
		// a server named `silent.…` never answers: how the browser shows a share that hangs
		const state = s?.spec.server.startsWith("silent.") ? "stalled" : s?.state;
		return {
			name,
			state: state ?? "missing",
			since: s?.since ?? null,
			message: s?.message ?? (s ? null : "The mount unit is gone"),
			freeBytes: state === "mounted" ? 2 * GIB * 100 : null,
			sizeBytes: state === "mounted" ? 4 * GIB * 1000 : null,
			...(state === "unmounted" && s?.armed ? { onDemand: true } : {}),
		};
	};
	const aptState = mockAptCheckLog(process.env.NEO_MOCK_APT);
	const apt = createMockApt(
		{ ...(aptState ? { checkLog: aptState } : {}), ...opts.apt },
		now,
	);
	const preboot = createMockPreboot(
		opts.encryption ?? mockEncryptionMode(process.env.NEO_MOCK_ENCRYPTION),
		now,
	);
	const hwcheck = createMockHwcheck(opts.hwcheck ?? {}, now);
	const journal = createMockJournal(now);
	const firmware = new Map<string, MockFirmware>();
	const staged = new Map<string, MockFirmware>();
	const firmwareLog: {
		op: "read" | "stage" | "commit" | "revert" | "keep";
		uuid: string;
	}[] = [];
	let failing: "stage" | "commit" | "revert" | null = null;
	const firmwareCall = (op: string, data: unknown): unknown => {
		if (op === "vm.firmware.read") {
			const { uuid } = data as { uuid: string };
			firmwareLog.push({ op: "read", uuid });
			const state = firmware.get(uuid);
			return {
				nvram: state?.nvram ?? null,
				tpm: state?.tpm ?? null,
				skipped: [],
			};
		}
		const { uuid, step, nvram, tpm } = data as {
			uuid: string;
			step: "stage" | "commit" | "revert" | "keep";
			nvram?: string;
			tpm?: { name: string; data: string }[];
		};
		firmwareLog.push({ op: step, uuid });
		if (failing === step) {
			failing = null;
			throw new NeoError("INTERNAL", `the mock ${step} was told to fail`);
		}
		if (step === "stage") {
			if (nvram === undefined && (tpm?.length ?? 0) === 0)
				throw new NeoError("INVALID", "Nothing to stage");
			staged.set(uuid, { nvram: nvram ?? null, tpm: tpm ?? null });
		} else if (step === "commit") {
			const next = staged.get(uuid);
			if (!next) throw new NeoError("NOT_FOUND", "Nothing is staged");
			const old = firmware.get(uuid);
			firmware.set(uuid, {
				nvram: next.nvram ?? old?.nvram ?? null,
				tpm: next.tpm ?? old?.tpm ?? null,
			});
			staged.delete(uuid);
		} else if (step === "keep") {
			// copies only: nothing of the machine's state changes
			return firmware.has(uuid) || staged.has(uuid)
				? { ok: true, kept: `/var/lib/libvirt/neo-firmware/${uuid}` }
				: { ok: true };
		} else {
			staged.delete(uuid);
		}
		return { ok: true };
	};
	return {
		apt,
		setFirmware(uuid, state) {
			if (state) firmware.set(uuid, state);
			else firmware.delete(uuid);
		},
		firmware: (uuid) => firmware.get(uuid) ?? null,
		firmwareCalls: () => [...firmwareLog],
		failFirmware(step) {
			failing = step;
		},
		setMountState(name, state, message) {
			const s = shares.get(name);
			if (!s) throw new Error(`no such mock share: ${name}`);
			s.state = state;
			s.message = message ?? null;
			s.since = now();
		},
		mounts: () => [...shares.values()],
		notesBind: () => bound,
		failNotesBind(error) {
			bindFailure = error;
		},
		async available() {
			return running;
		},
		async call(op, args, callOpts) {
			if (!running)
				throw new NeoError(
					"UNAVAILABLE",
					"neo-helper is not running (sudo systemctl status neo-helper.socket)",
				);
			// The same argument check as the real helper's: a hostile name is INVALID here too.
			const checked = HELPER_OPS[op].args.safeParse(args);
			if (!checked.success)
				throw new NeoError("INVALID", "Invalid helper arguments");
			if (op === "helper.ping") return { version: "0.0.0-mock" } as never;
			if (op === "proc.top")
				return mockProcTop(
					checked.data as { sort: "cpu" | "mem"; limit: number },
					now(),
				) as never;
			if (op === "proc.sample")
				return HELPER_OPS[op].result.parse(
					processes.sample((checked.data as { describe: number[] }).describe),
				) as never;
			if (op === "proc.files")
				return HELPER_OPS[op].result.parse(
					processes.files((checked.data as { shares: string[] }).shares),
				) as never;
			if (op === "proc.sockets")
				return HELPER_OPS[op].result.parse(
					processes.sockets((checked.data as { inodes: number[] }).inodes),
				) as never;
			if (op === "power.read") return mockPowerRead(now()) as never;
			if (
				op === "hwcheck.start" ||
				op === "hwcheck.status" ||
				op === "hwcheck.cancel" ||
				op === "smart.read"
			)
				return HELPER_OPS[op].result.parse(
					hwcheck.call(op, checked.data),
				) as never;
			// A mock host stands in for a box in dev mode: it is switched off and let go of in words only.
			if (
				op === "system.poweroff" ||
				op === "box.release" ||
				op === "box.terminal.set"
			)
				return { ok: true } as never;
			if (op === "journal.boots") return journal.boots() as never;
			if (op === "journal.read")
				return journal.read(checked.data as JournalReadArgs) as never;
			if (op === "service.restart") {
				opts.onOps?.({
					service: (checked.data as { service: string }).service,
				});
				return { ok: true, at: Date.now() } as never;
			}
			if (op === "tailscale.routes.set") {
				const { routes } = checked.data as { routes: string[] };
				// The real helper checks again whatever the server sent.
				if (
					!routes.every(isHelperSafeRoute) ||
					new Set(routes).size !== routes.length
				)
					throw new NeoError("INVALID", "Invalid helper arguments");
				tailscaleRoutes.set(routes);
				return { ok: true } as never;
			}
			if (op === "host.settings.check") return { ok: true } as never;
			if (op === "host.neod.restart") {
				hostSettings.restart();
				return { ok: true } as never;
			}
			if (op === "host.timezone.set") {
				hostSettings.setZone((checked.data as { zone: string }).zone);
				return { ok: true } as never;
			}
			if (op === "host.ntp.set") {
				hostSettings.setNtp((checked.data as { enabled: boolean }).enabled);
				return { ok: true } as never;
			}
			if (op === "host.name.set") {
				hostSettings.setName((checked.data as { name: string }).name);
				return { ok: true } as never;
			}
			// The mock host has no encrypted state and no Caddy storage: there is never a certificate to copy.
			if (op === "statelock.tls.sync")
				return { changed: false, found: false } as never;
			// ... and no state lock to check.
			if (op === "statelock.lockout.check") return { problems: [] } as never;
			if (op === "disk.drives") return driveHost.list(now()) as never;
			if (op === "drive.health") {
				const { driveId } = checked.data as { driveId: string };
				// as slow as a drive that is asked, so the page has something to wait for
				if (driveHealthMs > 0)
					await new Promise((resolve) => setTimeout(resolve, driveHealthMs));
				if (!driveHost.list(now()).drives.some((d) => d.id === driveId))
					throw new NeoError(
						"NOT_FOUND",
						"That drive is not there any more. Look at the list again.",
					);
				return HELPER_OPS[op].result.parse(
					mockDriveReading({ scenario: driveScenario, driveId, at: now() }),
				) as never;
			}
			if (op === "drive.mount")
				return driveHost.mount(checked.data as never) as never;
			if (op === "drive.unmount")
				return driveHost.unmount(checked.data as never) as never;
			if (op === "drive.eject")
				return driveHost.eject(checked.data as never) as never;
			if (op === "drive.format")
				return driveHost.format(checked.data as never) as never;
			if (op === "drive.partition")
				return driveHost.partition(checked.data as never) as never;
			if (op.startsWith("datadisk.")) {
				const data = driveHost.data;
				const args = checked.data as never;
				const progress = callOpts?.onProgress as
					| ((p: unknown) => void)
					| undefined;
				const answers: Record<string, () => unknown> = {
					"datadisk.peek": () => data.peek(args),
					"datadisk.erase": () => data.erase(args, progress),
					"datadisk.attach": () => data.attach(args, progress),
					"datadisk.unlock": () => data.unlock(args),
					"datadisk.start": () => data.start(args),
					"datadisk.stop": () => data.stop(args),
					"datadisk.eject": () => data.eject(args),
					"datadisk.detach": () => data.detach(args),
					"datadisk.restore": () => data.restore(args),
					"datadisk.folder": () => data.folder(args),
					"datadisk.header": () => data.header(args),
					"datadisk.status": () => data.status(),
				};
				const answer = answers[op];
				if (["datadisk.stop", "datadisk.eject", "datadisk.detach"].includes(op))
					dockerStore.requireNotOn((checked.data as { slot: DataSlot }).slot);
				if (answer)
					return HELPER_OPS[op as "datadisk.status"].result.parse(
						await answer(),
					) as never;
			}
			if (op.startsWith("docker.store.")) {
				const args = checked.data as { place: DockerPlace };
				const answers: Record<string, () => unknown> = {
					"docker.store.status": () => dockerStore.status(),
					"docker.store.measure": () => dockerStore.measure(args),
					"docker.store.stop": () => dockerStore.stop(),
					"docker.store.copy": () =>
						dockerStore.copy(
							args,
							callOpts?.onProgress as (p: DockerStoreCopyProgress) => void,
							callOpts?.signal,
						),
					"docker.store.switch": () => dockerStore.switch(args),
					"docker.store.start": () => dockerStore.start(),
					"docker.store.leave": () => dockerStore.leave(),
					"docker.store.discard": () => dockerStore.discard(),
					"docker.store.remove": () => dockerStore.remove(args),
				};
				const answer = answers[op];
				if (answer)
					return HELPER_OPS[op as "docker.store.status"].result.parse(
						await answer(),
					) as never;
			}
			if (op === "machine.disk.look" || op === "machine.disk.fetch") {
				const args = checked.data as MachineDiskFetchArgs;
				const facts = await opts.vm?.diskFacts(args.name, args.target);
				if (!opts.vm || !facts || facts.uuid !== args.uuid)
					throw new NeoError("NOT_FOUND", `There is no machine ${args.name}`);
				const data = opts.vm.hostFiles.get(facts.path ?? "");
				if (!facts.path || !data)
					throw new NeoError("CONFLICT", "The disk's file is not there");
				if (facts.others.length > 0)
					throw new NeoError("CONFLICT", "Another machine uses the same file");
				// the mock keeps no times of these files: another content is another stamp
				const sha256 = createHash("sha256").update(data).digest("hex");
				const stamp = `1:1:${data.length}:${BigInt(`0x${sha256.slice(0, 16)}`)}:1:1`;
				if (op === "machine.disk.look")
					return {
						path: facts.path,
						format: facts.format === "raw" ? "raw" : "qcow2",
						bytes: data.length,
						allocatedBytes: data.length,
						head:
							facts.format === "raw"
								? ""
								: data.subarray(0, 65_536).toString("base64"),
						stamp,
					} as never;
				if (facts.running)
					throw new NeoError(
						"CONFLICT",
						`${args.name} is running. Shut it down first.`,
					);
				const pool = poolOfPlace(args.place);
				if ((await opts.vm.volumes(pool)).some((v) => v.name === args.volume))
					throw new NeoError("CONFLICT", DISK_FILE_THERE);
				opts.vm.putVolume(pool, args.volume, Buffer.from(data));
				return {
					path: facts.path,
					bytes: data.length,
					sha256,
					stamp,
				} as never;
			}
			if (op === "system-move.erase-plan")
				return driveHost.erasePlan(checked.data as never) as never;
			if (op === "system-move.erase-old")
				return (await driveHost.eraseOld(checked.data as never, {
					...(callOpts?.signal ? { signal: callOpts.signal } : {}),
					...(callOpts?.onProgress
						? {
								onProgress: (p: unknown) =>
									(callOpts.onProgress as (p: unknown) => void)(p),
							}
						: {}),
				})) as never;
			if (op === "disk.scan") {
				const here: MockDiskMount[] = [
					{
						mountPoint: "/",
						fstype: "ext4",
						source: "/dev/sda2",
						sizeBytes: 931 * GIB,
					},
					{
						mountPoint: "/var/lib/libvirt",
						fstype: "xfs",
						source: "/dev/sdb1",
						sizeBytes: 1800 * GIB,
					},
					...[...shares.values()]
						.filter((s) => s.state === "mounted")
						.map((s) => ({
							mountPoint: `/mnt/neo/${s.spec.name}`,
							fstype: "nfs",
							source: `${s.spec.server}:${s.spec.export}`,
							sizeBytes: 4 * 1000 * GIB,
						})),
				];
				const mounts = opts.secondBox
					? SECOND_BOX_MOUNTS.map((m) => ({
							mountPoint: m.mount,
							fstype: m.fstype,
							source: m.source,
							sizeBytes: m.totalBytes,
						}))
					: here;
				const answer = mockDiskScan(
					checked.data as { root: string; allowedNas: string[] },
					mounts,
					false,
					opts.secondBox,
				);
				const ms =
					opts.diskScanMs ?? Number(process.env.NEO_MOCK_DISK_SCAN_MS ?? 0);
				const stopped = await slowScan(
					answer,
					ms,
					callOpts as Parameters<typeof slowScan>[2],
				);
				return (stopped ? { ...answer, complete: false } : answer) as never;
			}
			if (op.startsWith("mount."))
				return HELPER_OPS[op].result.parse(
					mountCall(op, checked.data),
				) as never;
			if (op === "notes.bind.start") {
				const { share } = checked.data as { share: string };
				if (bindFailure) throw bindFailure;
				if (!shares.has(share))
					throw new NeoError("NOT_FOUND", "That share is not set up");
				bound = share;
				return { ok: true } as never;
			}
			if (op === "notes.bind.stop") {
				bound = null;
				return { ok: true } as never;
			}
			// Memory's bind: the mock writes no mount table, so it only answers for a share that is set up.
			if (op === "memory.bind.start") {
				const { share } = checked.data as { share: string };
				if (!shares.has(share))
					throw new NeoError("NOT_FOUND", "That share is not set up");
				return { ok: true } as never;
			}
			if (op === "memory.bind.stop") return { ok: true } as never;
			if (op === "system.reboot") opts.onOps?.({ host: "reboot" });
			if (
				op.startsWith("apt.") ||
				op.startsWith("autoupdate.") ||
				op === "system.reboot"
			)
				return HELPER_OPS[op].result.parse(apt.call(op, checked.data)) as never;
			if (op === "preboot.status") return preboot.status() as never;
			if (op === "preboot.attempts") return preboot.attempts() as never;
			if (op === "preboot.refresh") return preboot.refresh() as never;
			// The mock host has no systemd to stop neo and no data to swap: the restore of neo in place stages and ends here.
			if (op === "neo.self.restore") return { started: true } as never;
			if (op.startsWith("neo.update."))
				throw new NeoError(
					"UNAVAILABLE",
					"neod cannot update itself on the mock host",
				);
			if (op.startsWith("vm.firmware."))
				return HELPER_OPS[op].result.parse(
					firmwareCall(op, checked.data),
				) as never;
			if (op === "qemu.log.tail") {
				const a = checked.data as { domain: string; lines: number };
				if (!machines.includes(a.domain))
					throw new NeoError("NOT_FOUND", "Nothing there to read");
				const all = logOf(a.domain);
				return {
					lines: all.slice(-a.lines),
					truncated: all.length > a.lines,
				} as never;
			}
			const a = checked.data as { volume: string };
			const info = volumes[a.volume];
			if (!info) throw new NeoError("NOT_FOUND", "Nothing there to read");
			return info as never;
		},
	};
}

/** How many progress reports a slow mock scan makes on the way. */
const SLOW_SCAN_STEPS = 5;

/**
 * The mock's walk when it is made slow: `ms` in all, a report after each step (bytes and entries growing toward what the answer
 * has, a top-level folder of the tree), cut short by a `stop`. True when it was stopped (or was before it began).
 */
async function slowScan(
	answer: DiskScanResult,
	ms: number,
	callOpts:
		| { signal?: AbortSignal; onProgress?: (p: DiskScanProgress) => void }
		| undefined,
): Promise<boolean> {
	const signal = callOpts?.signal;
	if (signal?.aborted) return true;
	if (!Number.isFinite(ms) || ms <= 0) return false;
	const top = (answer.tree.children ?? []).filter((c) => c.dir);
	const entries = answer.files + answer.dirs;
	for (let step = 1; step <= SLOW_SCAN_STEPS; step++) {
		await new Promise<void>((resolve) => {
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms / SLOW_SCAN_STEPS);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		if (signal?.aborted) return true;
		const name = top[(step - 1) % Math.max(1, top.length)]?.name;
		const folder =
			name === undefined
				? answer.root
				: `${answer.root === "/" ? "" : answer.root}/${name}`;
		const share = step / (SLOW_SCAN_STEPS + 1);
		try {
			callOpts?.onProgress?.({
				bytes: Math.floor(answer.total.disk * share),
				entries: Math.floor(entries * share),
				folder,
			});
		} catch {
			// a listener never ends the walk
		}
	}
	return false;
}
