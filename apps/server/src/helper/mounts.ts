import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	rmdir,
} from "node:fs/promises";
import { join } from "node:path";
import {
	automountUnitOf,
	MOUNT_ROOT,
	type MountName,
	mountPointOf,
	mountUnitOf,
	NeoError,
	NfsMountSpec,
	type NfsMountStatus,
} from "@neo/shared";
import type { z } from "zod";
import { parseMountinfo, trimSlash } from "../mountinfo.js";
import {
	FIXED,
	LIMITS,
	type MountProbe,
	probeMount,
	type RunChild,
	unitDirs,
} from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";
import { mapLimit, readBounded, scopeOf } from "./proc.js";
import { cleanText } from "./proc-redact.js";
import { nfsMountAt, readMountinfo, walkShareFiles } from "./share-files.js";
import { createUnitStore, UNIT_MARKER, type UnitStore } from "./units.js";

// NFS mounts as systemd units (4.2a). The helper writes `mnt-neo-<name>.mount` and `.automount` from `renderMountUnit`
// and nothing else: the unit text is built from a validated NfsMountSpec only, the options are fixed (no user options
// exist at all), and systemd does the mounting. The helper never runs `mount` itself.

/** The only unit names this module may touch. `MountName` has no `-`, so no unit name needs escaping. */
export const MOUNT_UNIT_NAMES: RegExp[] = [
	/^mnt-neo-[a-z][a-z0-9]{0,30}\.mount$/,
	/^mnt-neo-[a-z][a-z0-9]{0,30}\.automount$/,
];

/** A spec as a caller may hand it in (the version has a default). The renderers parse it again. */
export type MountSpecInput = z.input<typeof NfsMountSpec>;

/** The fixed mount options. Only the version and read-only vary. `vers=3` also needs `proto=tcp,nolock`. */
export function mountOptions(spec: NfsMountSpec): string {
	const parts = [
		`vers=${spec.version}`,
		spec.readOnly ? "ro" : "rw",
		"hard",
		"timeo=150",
		"retrans=3",
		"noexec",
		"nosuid",
		"nodev",
		"_netdev",
		"nofail",
		"x-systemd.mount-timeout=30s",
	];
	// v3 locking needs rpc.statd on both sides and nothing here relies on cross-host locks.
	if (spec.version === "3") parts.push("proto=tcp", "nolock");
	return parts.join(",");
}

const oneLine = (text: string): string => {
	if (/[\r\n\0]/.test(text)) throw new Error("unit value with a line break");
	return text;
};

/** The text of `mnt-neo-<name>.mount`. The spec is parsed again here: a caller cannot hand in anything unchecked. */
export function renderMountUnit(input: MountSpecInput): string {
	const spec = NfsMountSpec.parse(input);
	return `${[
		UNIT_MARKER,
		`# NFS share "${spec.name}" (managed by neo, change it in Settings > Storage)`,
		"[Unit]",
		`Description=neo NFS share ${spec.name}`,
		"After=network-online.target",
		"Wants=network-online.target",
		"",
		"[Mount]",
		oneLine(`What=${spec.server}:${spec.export}`),
		`Where=${mountPointOf(spec.name)}`,
		`Type=${spec.version === "3" ? "nfs" : "nfs4"}`,
		`Options=${mountOptions(spec)}`,
		"TimeoutSec=45",
	].join("\n")}\n`;
}

export function renderAutomountUnit(input: MountSpecInput): string {
	const spec = NfsMountSpec.parse(input);
	return `${[
		UNIT_MARKER,
		`# Automount of the NFS share "${spec.name}" (managed by neo)`,
		"[Unit]",
		`Description=neo NFS share ${spec.name} (automount)`,
		"",
		"[Automount]",
		`Where=${mountPointOf(spec.name)}`,
		"TimeoutIdleSec=0",
		"",
		"[Install]",
		"WantedBy=remote-fs.target",
	].join("\n")}\n`;
}

const WHAT = /^What=([^:\n]{1,200}):(\/[^\n]{1,200})$/m;
const OPTIONS = /^Options=vers=(4\.2|4\.1|4|3),(ro|rw),/m;

/**
 * The spec a mount unit stands for, or null. The unit must be exactly what `renderMountUnit` makes of the spec read
 * from it; a hand-edited unit is not reported, so the storage service writes it again.
 */
export function parseMountUnit(
	name: MountName,
	text: string,
): NfsMountSpec | null {
	const what = WHAT.exec(text);
	const options = OPTIONS.exec(text);
	if (!what || !options) return null;
	const candidate = NfsMountSpec.safeParse({
		name,
		server: what[1],
		export: what[2],
		version: options[1],
		readOnly: options[2] === "ro",
	});
	if (!candidate.success) return null;
	return renderMountUnit(candidate.data) === text ? candidate.data : null;
}

const nameOfUnit = (unit: string): string =>
	unit.replace(/^mnt-neo-/, "").replace(/\.(auto)?mount$/, "");

export interface MountDeps {
	unitDir: string;
	/** With the state lock: the folder of the encrypted volume the units are kept in (`unitDir` is then tmpfs). See `UnitStoreOptions`. */
	persistDir?: string;
	mountRoot: string;
	run?: RunChild;
	systemctl?: string;
	/** `stat -f` of a path; tests replace it. */
	probe?: (path: string) => Promise<MountProbe>;
	/** How long `mount.status` waits for the probe in all, whatever the probe does. */
	probeDeadlineMs?: number;
	now?: () => number;
	/** Where the process table is (`/proc`); tests point it at a temp dir. */
	procRoot?: string;
	/** Bounds of the holder scan of a busy share; tests lower them. */
	holderLimits?: HolderLimits;
}

export const defaultMountDeps = (): MountDeps => ({
	...unitDirs(),
	mountRoot: FIXED.mountRoot,
});

const MAX_HOLDERS = 5;

export interface MountHolder {
	pid: number;
	comm: string;
	/**
	 * Set when what it holds does not keep the share's mount busy, being on another mount: a container's, or a bind of the
	 * host's own.
	 */
	through?: "container" | "bind";
}

/** The bounds of the holder scan: fds read per process, entries the walk keeps, and the time for the whole scan. */
export interface HolderLimits {
	maxFds?: number;
	maxHeld?: number;
	deadlineMs?: number;
}

/**
 * The processes that hold a share. First those with their cwd, root or an open file at the mount point or below it: one of
 * them is what keeps it from being unmounted, so they must not fall off the end of a refusal that names five. Then those
 * with a file or cwd on another mount of the share (a container has it at a path of its own; see share-files.ts). Such a
 * mount is told by the share's device AND by its source being the share's or a folder below it: the shares of one file
 * system on the NAS have one device. Of the first group a container comes last: it can have the share at the same path,
 * privately bound, which blocks nothing. A container is a process whose control group names one and that has a mount
 * namespace of its own. The namespace alone says nothing: services and machines have one too, and their copy of the
 * share's mount follows the host's and does keep it busy. Each group is in the order of the process numbers.
 *
 * Only `readlink` is used on `cwd`, `root`, `fd/*` and `ns/mnt`, plus reads of `comm`, of `cgroup` and, for the other
 * mounts, of `mountinfo` and `fdinfo`: the kernel's own records, which never touch the NFS server, and nothing else of a process is
 * opened (never `mem`, `environ`, `maps`). Never throws: a pid that vanished or cannot be read (EACCES) is skipped.
 * Bounded: at most `maxFds` fds per process (4096) and `deadlineMs` for all (5 s), after which what was found so far is
 * returned.
 */
export async function findHolders(
	procRoot: string,
	point: string,
	limits: HolderLimits = {},
): Promise<MountHolder[]> {
	const maxFds = limits.maxFds ?? LIMITS.shareFilesMaxFds;
	const until = Date.now() + (limits.deadlineMs ?? 5000);
	const late = (): boolean => Date.now() >= until;
	const inside = (target: string): boolean =>
		target === point || target.startsWith(`${point}/`);
	const link = (path: string) => readlink(path).catch(() => null);
	const holds = async (dir: string): Promise<boolean> => {
		for (const slot of ["cwd", "root"]) {
			if (late()) return false;
			const target = await link(join(dir, slot));
			if (target !== null && inside(target)) return true;
		}
		const fds = (await readdir(join(dir, "fd")).catch(() => [] as string[]))
			.sort((a, b) => Number(a) - Number(b))
			.slice(0, maxFds);
		for (const fd of fds) {
			if (late()) return false;
			const target = await link(join(dir, "fd", fd));
			if (target !== null && inside(target)) return true;
		}
		return false;
	};
	const pids = (await readdir(procRoot).catch(() => [] as string[]))
		.filter((entry) => /^\d{1,10}$/.test(entry))
		.map(Number);
	const holding = new Set<number>();
	await mapLimit(pids, LIMITS.procConcurrency, async (pid) => {
		if (await holds(join(procRoot, String(pid)))) holding.add(pid);
	});
	// A link through another mount of the share does not name the mount point: find those by the share's device.
	const host = await readMountinfo(
		join(procRoot, "1", "mountinfo"),
		LIMITS.procMountinfoBytes,
	);
	const share = nfsMountAt(parseMountinfo(host.text), point);
	const elsewhere = new Set<number>();
	if (share !== null && !late()) {
		const source = trimSlash(share.source);
		await walkShareFiles({
			procRoot,
			devices: new Set([share.dev]),
			hostMountinfo: host.text,
			late,
			// Only the process numbers are wanted here, so nothing is kept and the cap on entries never cuts a holder off.
			wanted: (found) => {
				const from = trimSlash(found.mount.source);
				if (
					!holding.has(found.pid) &&
					source !== "" &&
					(from === source || from.startsWith(`${source}/`))
				)
					elsewhere.add(found.pid);
				return false;
			},
			limits: {
				...LIMITS,
				shareFilesMaxFds: maxFds,
				shareFilesMaxHeld: limits.maxHeld ?? LIMITS.shareFilesMaxHeld,
			},
		});
	}
	// A container that has the share at the host's own path has links like the host's, but its bind is private and does not
	// block the unmount: it comes after the others.
	const hostNs = await link(join(procRoot, "1", "ns", "mnt"));
	const away = new Set<number>();
	/** Those of a container: only when the host's namespace could be read is anybody called one. */
	const contained = new Set<number>();
	await mapLimit(
		[...holding, ...elsewhere],
		LIMITS.procConcurrency,
		async (pid) => {
			const ns = await link(join(procRoot, String(pid), "ns", "mnt"));
			if (hostNs === null || ns === hostNs) return;
			const cgroup = await readBounded(
				join(procRoot, String(pid), "cgroup"),
				LIMITS.procCgroupBytes,
			);
			if (scopeOf(cgroup?.toString("utf8") ?? null).kind !== "container")
				return;
			if (holding.has(pid)) away.add(pid);
			contained.add(pid);
		},
	);
	for (const pid of away) holding.delete(pid);
	const through = (pid: number): MountHolder["through"] => {
		if (contained.has(pid)) return "container";
		return elsewhere.has(pid) ? "bind" : undefined;
	};
	const inOrder = (pids: Set<number>) => [...pids].sort((a, b) => a - b);
	return Promise.all(
		[...inOrder(holding), ...inOrder(away), ...inOrder(elsewhere)].map(
			async (pid): Promise<MountHolder> => {
				const comm = await readFile(
					join(procRoot, String(pid), "comm"),
					"utf8",
				).catch(() => "");
				// A process names itself (prctl PR_SET_NAME): the text is cleaned before it can reach a message or a log.
				return {
					pid,
					comm: cleanText(comm, 40) || "unknown",
					through: through(pid),
				};
			},
		),
	);
}

class Deadline extends Error {}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Deadline()), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

const unixOf = (value: string | undefined): number | null => {
	const match = /^@(\d{1,13})$/.exec(value ?? "");
	return match ? Number(match[1]) * 1000 : null;
};

export type MountOp =
	| "mount.write"
	| "mount.remove"
	| "mount.start"
	| "mount.stop"
	| "mount.status"
	| "mount.list";

export function createMountModule(
	deps: MountDeps,
): OpsModule & { ops: Pick<Handlers, MountOp> } {
	const store: UnitStore = createUnitStore({
		dir: deps.unitDir,
		persistDir: deps.persistDir,
		allow: MOUNT_UNIT_NAMES,
		run: deps.run,
		systemctl: deps.systemctl,
	});
	const probe =
		deps.probe ?? ((path: string) => probeMount(path, { run: deps.run }));
	const deadlineMs = deps.probeDeadlineMs ?? LIMITS.mountProbeDeadlineMs;
	/**
	 * The probe of each mount point that has not come back yet, and when it began. One probe at a time per mount point: a hung
	 * server makes `stat` unkillable for as long as it is gone. Every `mount.status` that arrives meanwhile shares that probe
	 * (the answer is the same) and waits for it only for what is left of its deadline; a probe that is already past its deadline
	 * is a share that does not answer, and the caller is told at once.
	 */
	const inflight = new Map<
		string,
		{ pending: Promise<MountProbe>; startedAt: number }
	>();

	const requireUnits = async (name: MountName) => {
		const mount = await store.readOwnedUnit(mountUnitOf(name));
		const auto = await store.readOwnedUnit(automountUnitOf(name));
		if (mount === null || auto === null)
			throw new NeoError("NOT_FOUND", "That share is not set up");
	};

	/**
	 * Unmounts a share and stops its automount. Not forced, the order is the point: stopping the automount first
	 * detaches the whole mount point lazily (systemd does `umount2(MNT_DETACH)` repeatedly on the autofs path, which
	 * takes the NFS mount on top of it along), so a share that is in use would vanish under its users instead of
	 * refusing. The mount unit is stopped alone first; when that fails (a process has a file open there, or the server
	 * does not answer) nothing has changed and the answer is CONFLICT, naming the processes that hold the share when
	 * they can be found. Forced, that lazy detach is what is wanted: the automount is stopped first, then the mount unit
	 * (already gone by then), and programs still in the share keep the old view until they leave it. That needs the autofs
	 * layer under the NFS mount, which `mount.start` always makes (automount first). A forced stop that still fails is
	 * UNAVAILABLE, never CONFLICT, so nobody is offered "anyway" again.
	 */
	async function stopShare(
		name: MountName,
		have = { mount: true, auto: true },
		force = false,
	): Promise<void> {
		if (force) {
			// A forced stop that still fails is not "busy": CONFLICT would make the UI offer force again, forever.
			try {
				if (have.auto) await store.stop([automountUnitOf(name)]);
				if (have.mount) await store.stop([mountUnitOf(name)]);
			} catch (error) {
				if (error instanceof NeoError && error.code === "UNAVAILABLE")
					throw new NeoError(
						"UNAVAILABLE",
						"The share could not be detached. Check the server, then try again or restart the host",
					);
				throw error;
			}
			return;
		}
		if (have.mount)
			try {
				await store.stop([mountUnitOf(name)]);
			} catch (error) {
				if (error instanceof NeoError && error.code === "UNAVAILABLE")
					throw new NeoError("CONFLICT", await busyMessage(name));
				throw error;
			}
		if (have.auto) await store.stop([automountUnitOf(name)]);
	}

	/** The refusal text of a busy share: the holders by name and pid when the scan finds any. */
	async function busyMessage(name: MountName): Promise<string> {
		const holders = await findHolders(
			deps.procRoot ?? "/proc",
			join(deps.mountRoot, name),
			deps.holderLimits,
		);
		if (holders.length === 0)
			return "The share is busy or could not be unmounted";
		const shown = holders
			.slice(0, MAX_HOLDERS)
			.map((h) => `${h.comm} (pid ${h.pid})`)
			.join(", ");
		const more =
			holders.length > MAX_HOLDERS
				? ` and ${holders.length - MAX_HOLDERS} more`
				: "";
		const list = `${shown}${more}`;
		// Somebody on the share's own mount keeps it busy. Without one, the cause is something no scan of holders sees (a
		// hung server, a mount inside the share), and the ones found must not be given as it.
		if (holders.some((h) => h.through === undefined))
			return `The share is busy: ${list}`;
		return holders.every((h) => h.through === "container")
			? `The share could not be unmounted. Programs in containers also use it: ${list}`
			: `The share could not be unmounted. Programs also use it through another folder: ${list}`;
	}

	async function ensureMountPoint(name: MountName): Promise<void> {
		const root = deps.mountRoot;
		const rootInfo = await lstat(root).catch(() => null);
		if (!rootInfo?.isDirectory())
			throw new NeoError(
				"UNAVAILABLE",
				`${MOUNT_ROOT} does not exist (run the neod installer again)`,
			);
		const point = join(root, name);
		// Never stat the mount point itself: on a share whose automount is up, a stat triggers the mount (45 s against a
		// server that does not answer). The parent's directory listing names the entry and its type without touching it.
		const entries = await readdir(root, { withFileTypes: true }).catch(
			() => null,
		);
		const entry = entries?.find((e) => e.name === name);
		if (entry) {
			if (!entry.isDirectory())
				throw new NeoError("CONFLICT", "The mount point is not a folder");
			return;
		}
		await mkdir(point, { mode: 0o755 });
		await chmod(point, 0o755);
	}

	async function status(name: MountName): Promise<NfsMountStatus> {
		const base = {
			name,
			since: null,
			message: null,
			freeBytes: null,
			sizeBytes: null,
		} satisfies Omit<NfsMountStatus, "state">;
		const unit = mountUnitOf(name);
		if ((await store.readOwnedUnit(unit)) === null)
			return { ...base, state: "missing", message: "The mount unit is gone" };
		const shown = await store.show(unit, [
			"LoadState",
			"ActiveState",
			"SubState",
			"Result",
			"ActiveEnterTimestamp",
			"InactiveEnterTimestamp",
		]);
		const active = shown.ActiveState ?? "";
		const enteredActive = unixOf(shown.ActiveEnterTimestamp);
		const enteredInactive = unixOf(shown.InactiveEnterTimestamp);
		/** Not mounted: whether the automount waits for the first use. Asks systemd only, so it mounts nothing. */
		const unmounted = async (
			message: string | null = null,
		): Promise<NfsMountStatus> => {
			const auto = await store.show(automountUnitOf(name), ["ActiveState"]);
			return {
				...base,
				state: "unmounted",
				since: enteredInactive,
				message,
				...(auto.ActiveState === "active" ? { onDemand: true } : {}),
			};
		};
		if (shown.LoadState === "not-found")
			return {
				...base,
				state: "missing",
				message: "The mount unit is not loaded",
			};
		if (active === "failed")
			return {
				...base,
				state: "failed",
				since: enteredInactive,
				message: `The mount failed (${(shown.Result ?? "error").slice(0, 40)}). See: journalctl -u ${unit}`,
			};
		if (active === "deactivating")
			return {
				...base,
				state: "stalled",
				since: enteredInactive,
				message: "The share is being unmounted and is not answering",
			};
		if (active === "activating") return unmounted("Mounting");
		if (active !== "active") return unmounted();
		// Active: ask the file system, in a child with a kill timer, and never twice at once for the same mount point.
		const point = join(deps.mountRoot, name);
		let flight = inflight.get(point);
		const waitMs = flight
			? deadlineMs - (Date.now() - flight.startedAt)
			: deadlineMs;
		if (waitMs <= 0)
			return {
				...base,
				state: "stalled",
				since: enteredActive,
				message: "The server is not answering",
			};
		if (!flight) {
			const pending = probe(point);
			const started = { pending, startedAt: Date.now() };
			flight = started;
			inflight.set(point, started);
			const done = () => {
				if (inflight.get(point) === started) inflight.delete(point);
			};
			pending.then(done, done);
		}
		try {
			const result = await withDeadline(flight.pending, waitMs);
			if (!result.type.startsWith("nfs"))
				// The automount is waiting, or the mount is not there: nothing mounted yet.
				return await unmounted();
			return {
				...base,
				state: "mounted",
				since: enteredActive,
				freeBytes: result.freeBytes,
				sizeBytes: result.sizeBytes,
			};
		} catch (error) {
			if (
				error instanceof Deadline ||
				(error instanceof NeoError && error.code === "UNAVAILABLE")
			)
				return {
					...base,
					state: "stalled",
					since: enteredActive,
					message: "The server is not answering",
				};
			return {
				...base,
				state: "failed",
				since: enteredActive,
				message: "The share could not be read",
			};
		}
	}

	const ok = { ok: true } as const;

	return {
		unitNames: MOUNT_UNIT_NAMES,
		ops: {
			async "mount.write"({ spec }) {
				const mountText = renderMountUnit(spec);
				const autoText = renderAutomountUnit(spec);
				await ensureMountPoint(spec.name);
				await store.writeOwnedUnit(mountUnitOf(spec.name), mountText);
				await store.writeOwnedUnit(automountUnitOf(spec.name), autoText);
				await store.enableNow(automountUnitOf(spec.name));
				return ok;
			},

			async "mount.start"({ name }) {
				await requireUnits(name);
				// The automount first, so the autofs layer is always under the NFS mount (a forced stop detaches the share by
				// stopping the automount). It refuses when the point is already a mount point (a direct mount from before);
				// that, or any other failure here, is not the caller's problem: the mount unit decides.
				await store.start(automountUnitOf(name)).catch(() => {});
				try {
					await store.start(mountUnitOf(name));
				} catch (error) {
					if (error instanceof NeoError && error.code === "UNAVAILABLE")
						throw new NeoError(
							"UNAVAILABLE",
							"The share did not mount. Check the server address, the export path and that the server allows this host",
						);
					throw error;
				}
				return ok;
			},

			async "mount.stop"({ name, force }) {
				await requireUnits(name);
				await stopShare(name, undefined, force === true);
				return ok;
			},

			async "mount.remove"({ name }) {
				const mount = mountUnitOf(name);
				const auto = automountUnitOf(name);
				// Units that are not ours are never touched, not even to stop them.
				const haveMount = (await store.readOwnedUnit(mount)) !== null;
				const haveAuto = (await store.readOwnedUnit(auto)) !== null;
				if (haveMount || haveAuto) {
					await stopShare(name, { mount: haveMount, auto: haveAuto });
					if (haveAuto) await store.disableNow(auto).catch(() => {});
					await store.removeOwnedUnit(auto);
					await store.removeOwnedUnit(mount);
				}
				// Only an empty folder goes; a mount point with files in it (or still mounted) stays.
				await rmdir(join(deps.mountRoot, name)).catch(() => {});
				return ok;
			},

			"mount.status": ({ name }) => status(name),

			async "mount.list"() {
				const specs: NfsMountSpec[] = [];
				for (const unit of await store.listUnits()) {
					if (!unit.endsWith(".mount")) continue;
					const name = nameOfUnit(unit) as MountName;
					const text = await store.readOwnedUnit(unit).catch(() => null);
					if (text === null) continue;
					const spec = parseMountUnit(name, text);
					if (spec) specs.push(spec);
				}
				return specs;
			},
		},
	};
}
