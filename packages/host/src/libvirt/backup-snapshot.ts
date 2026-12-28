import { basename, dirname, resolve } from "node:path";
import {
	IsoName,
	isVmDiskPool,
	NeoError,
	VM_DISK_POOLS,
	type VmPoolName,
	vmFileAt,
	vmPoolDir,
	vmVolumeOfRef,
	vmVolumeRef,
} from "@neo/shared";
import type { BackupSnapshot, VmDriver, VmLayerFacts } from "../ports.js";
import {
	checkBackupTargets as checkTargets,
	isEmptyLayer,
	BACKUP_RUN_ID as JOB_ID,
	MERGE_URI,
	MergeRefused,
	mergeMarkOf,
	backupRunId as runId,
	DRIVE_TARGET_NAME as TARGET,
} from "./backup-layer.js";
import type { Domains } from "./domains.js";
import { domainRef, listDomainRows } from "./domains.js";
import { virshError } from "./errors.js";
import { isNeoOverlay, overlayIdOf, overlayName } from "./overlay-name.js";
import {
	type ParsedDisk,
	type ParsedDomain,
	parseDomainXml,
	parseDomstate,
} from "./parse.js";
import { parseVolumeNames, parseVolumeXml } from "./storage.js";
import { assertDomainName, isAmbiguousDomainRef, type Virsh } from "./virsh.js";

// The point-in-time view of a running machine's disks for a backup: a disk-only external snapshot of exactly the
// disks that are read (`--atomic`, `--no-metadata`: libvirt keeps nothing about it, the overlay's name is the whole
// record). The base files then stay frozen while the machine writes into the overlays; the caller streams the bases
// and ends the snapshot, which merges the overlays back with `blockcommit --active --pivot`. It is the method of the
// safety snapshot of auto-update (safety-snapshot.ts) for any number of disks, and with no guest freeze (Open decision
// 2: crash-consistent, like pulling the plug).
//
// A layer holds what the machine wrote since the snapshot. Its file is deleted only when libvirt has just said that no
// machine, running or defined, uses it, and no snapshot call can still be running for it: `dropUnused` (a run that knows
// its call is over) and `removeBackupLayer` (the recovery, which also asks that nothing was ever written into it). A virsh
// that was killed, that timed out or that lost libvirtd says nothing: libvirtd goes on and may switch the disk later.

type Methods = Pick<
	VmDriver,
	| "backupSnapshotSupport"
	| "beginBackupSnapshot"
	| "endBackupSnapshot"
	| "backupOverlayBytes"
	| "backupOverlays"
	| "removeBackupLayer"
> &
	VmLayerFacts;

export interface BackupSnapshotDeps {
	/** The first bytes of a volume of a pool of machine disks: whether anything was written into a layer is in them. */
	readHead: (pool: VmPoolName, volume: string) => Promise<Buffer>;
	/** Waits between two looks for a snapshot whose answer never came (a seam: tests do not wait). */
	wait?: (ms: number) => Promise<void>;
}

const MARKER = ".neo-bk-";
const SNAPSHOT_MS = 10 * 60_000;
/** The merge of a big overlay can take hours. */
const MERGE_MS = 6 * 3_600_000;
/** How long a snapshot whose answer never came is waited for, and how often it is looked. */
const LATE_MS = 60_000;
const LATE_STEP_MS = 2_000;
/** How long a merge waits for the pool to learn of a layer it could not be told of, and how often it asks. */
const UNSEEN_MS = 10 * 60_000;
const UNSEEN_STEP_MS = 5_000;
/** How often, and how far apart, libvirt is asked whether it works on a machine before the answer is "yes". */
const BUSY_LOOKS = 5;
const BUSY_STEP_MS = 1_000;
/** What virsh says when it lost libvirtd on the way: the call may be running there all the same. */
export const LOST_ANSWER =
	/end of file while reading|cannot (?:recv|receive|write) data|connection reset|client socket is closed|connection (?:is )?closed|broken pipe|keepalive|failed to (?:re)?connect/i;
/** virsh's words for a volume that is not there. */
const NO_VOLUME = /Storage volume not found|no storage vol with matching/i;

/** A machine name that can stand in a command as it is. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A command for the owner: neod's Terminal signs in as the login user, whose plain virsh sees no machine. */
const typed = (command: string): string =>
	`"sudo virsh -c qemu:///system ${command}"`;

/** A refusal that gives the owner commands to run: Home has room for them whole, a job's message does not. */
export class OwnerStep extends NeoError {
	constructor(message: string) {
		super("CONFLICT", message);
	}
}

const conflict = (message: string): never => {
	throw new NeoError("CONFLICT", message);
};

const isBkOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(MARKER);
const isAuOverlay = (volume: string | null): boolean =>
	volume !== null && volume.includes(".neo-au-");

type Looked =
	| { ok: false; reason: string; leftoverId?: string }
	| {
			ok: true;
			ref: string;
			parsed: ParsedDomain;
			disks: ParsedDisk[];
	  };

export function createBackupSnapshot(
	virsh: Virsh,
	domains: Domains,
	deps: BackupSnapshotDeps,
): Methods {
	const wait =
		deps.wait ??
		((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

	/**
	 * A call that changes a machine. `answered`: virsh ran to its end with what libvirt said, so the call is over. When it was
	 * killed, timed out or lost libvirtd it is not: nothing may be concluded from it.
	 */
	async function ask(
		args: string[],
		timeoutMs: number,
	): Promise<{ ok: true } | { ok: false; answered: boolean; error: unknown }> {
		try {
			const result = await virsh.raw(args, { timeoutMs });
			if (result.code === 0) return { ok: true };
			return {
				ok: false,
				answered: !LOST_ANSWER.test(result.stderr),
				error: virshError(result.stderr),
			};
		} catch (error) {
			return { ok: false, answered: false, error };
		}
	}

	async function stateOf(ref: string) {
		return parseDomstate(
			await virsh.run(["domstate", "--domain", ref, "--reason"]),
		).state;
	}

	/** Why the machine cannot be snapshotted for a backup, or the facts the snapshot needs. */
	async function look(name: string, targets: string[]): Promise<Looked> {
		const ref = await domainRef(virsh, name);
		const no = (reason: string, leftoverId?: string) => ({
			ok: false as const,
			reason,
			...(leftoverId ? { leftoverId } : {}),
		});
		const [liveXml, inactiveXml, info, snapshots, state] = await Promise.all([
			virsh.run(["dumpxml", "--domain", ref]),
			virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
			virsh.run(["dominfo", "--domain", ref]),
			virsh.run(["snapshot-list", "--domain", ref, "--name"]),
			stateOf(ref),
		]);
		const parsed = parseDomainXml(liveXml);
		// an unknown target is a mistake of the caller, not a property of the machine
		const picked: ParsedDisk[] = [];
		for (const target of targets) {
			const disk = parsed.disks.find((d) => d.target === target);
			if (!disk)
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
			picked.push(disk);
		}
		// first of all: a machine that runs on a neod layer is a state to clean up, and which run it belongs to is what the
		// caller needs
		const leftover = parsed.disks.find(
			(d) => !d.readonly && isBkOverlay(d.volume),
		);
		if (leftover) {
			return no(
				"a backup's working layer of an earlier run is still in place; neod merges it",
				overlayIdOf(leftover.volume as string)?.id,
			);
		}
		if (parsed.disks.some((d) => !d.readonly && isAuOverlay(d.volume)))
			return no("an auto-update safety snapshot is in place");
		if (state === "paused") return no(`${name} is paused`);
		if (state !== "running") return no(`${name} is not running`);
		if (!/^Persistent:\s+yes/m.test(info))
			return no(`${name} is not a persistent machine`);
		if (/^Managed save:\s+yes/m.test(info))
			return no(
				`${name} has a saved state (managed save); start it normally once first`,
			);
		if (snapshots.split("\n").some((l) => l.trim() !== ""))
			return no(
				`${name} has snapshots of its own; this backup copies the whole disk the old way`,
			);
		if (/<disk type='volume' device='disk'/.test(inactiveXml))
			return no(
				`${name} was defined by an older version of neod; shut it down and start it once`,
			);
		// these names go into `--diskspec <target>,snapshot=...,file=<dir>/<overlay>`, which libvirt runs as root: a comma
		// would add options of its own
		const odd = [
			...parsed.disks.map((d) => d.target),
			...parsed.cdroms.map((c) => c.target),
		].some((t) => !TARGET.test(t));
		if (
			odd ||
			picked.some(
				(d) => d.volume !== null && !IsoName.safeParse(d.volume).success,
			)
		)
			return no(
				`A disk or drive of ${name} has a name the backup does not accept (a comma, or an unusual character)`,
			);
		// a disk another machine may write to: the overlay would be merged into a base that changed under it
		if (parsed.disks.some((d) => !d.readonly && d.shareable))
			return no(
				`A disk of ${name} is shareable (another machine may write to it); a backup cannot freeze it`,
			);
		// only a TPM that swtpm emulates has state the helper can copy
		if (parsed.tpm && parsed.tpmBackend !== "emulator")
			return no(
				`The TPM of ${name} is not an emulated one (${parsed.tpmBackend ?? "unknown"} backend); its state cannot be copied`,
			);
		// The layer goes into both definitions only where they name the same file. A disk that the next start would take from
		// somewhere else would boot without what is written into the layer meanwhile: nothing is snapshotted then.
		const next = parseDomainXml(inactiveXml);
		for (const disk of picked) {
			if (next.disks.find((d) => d.target === disk.target)?.path !== disk.path)
				return no(
					`The disk ${disk.target} of ${name} is defined differently for its next start; shut it down and start it once`,
				);
			if (disk.readonly)
				return no(`The disk ${disk.target} of ${name} is read-only`);
			if (disk.format !== "qcow2")
				return no(`The disk ${disk.target} of ${name} is not a qcow2 image`);
			if (!isVmDiskPool(disk.pool) || disk.volume === null)
				return no(
					`The disk ${disk.target} of ${name} is not in neod's machine storage (a NAS share or another place)`,
				);
			// the frozen file alone would not be the whole disk
			if (disk.backing.length > 0)
				return no(`The disk ${disk.target} of ${name} sits on a base image`);
		}
		return { ok: true, ref, parsed, disks: picked };
	}

	// A layer lies next to its disk, so in any pool of machine disks. Outside this file and in the lists below it goes by `vmVolumeRef`:
	// the bare name in `neo-vms`, the pool before it on a data disk.

	/** The pools of machine disks that run now. The one of a data disk that is away does not, and nothing in it can be asked or merged. */
	async function diskPools(): Promise<VmPoolName[]> {
		const list = await virsh.run(["pool-list", "--name"]);
		const running = new Set(list.split("\n").map((l) => l.trim()));
		return VM_DISK_POOLS.filter((p) => p === "neo-vms" || running.has(p));
	}

	/** What a pool of machine disks holds, after it looked at its folder again (`refreshed`: whether it could). */
	async function filesOf(
		pool: VmPoolName,
	): Promise<{ refreshed: boolean; files: string[] }> {
		const refresh = await virsh.raw(["pool-refresh", "--pool", pool]);
		const list = ["vol-list", "--pool", pool];
		if (pool === "neo-vms")
			return {
				refreshed: refresh.code === 0,
				files: parseVolumeNames(await virsh.run(list)),
			};
		// a data disk that has just gone holds nothing anybody can work on; the other pools are answered all the same
		const raw = await virsh.raw(list);
		return {
			refreshed: refresh.code === 0,
			files:
				raw.code === 0
					? parseVolumeNames(raw.stdout).map((v) => vmVolumeRef(pool, v))
					: [],
		};
	}

	const deleteLayer = (ref: string) => {
		const { pool, volume } = vmVolumeOfRef(ref);
		return virsh.run(["vol-delete", "--pool", pool, "--vol", volume]);
	};

	/** The layers of one run that are volumes of a pool now, and whether the pools could look at their folders again. */
	async function overlaysOf(
		id: string,
	): Promise<{ refreshed: boolean; files: string[] }> {
		const suffix = `${MARKER}${id}.qcow2`;
		let refreshed = true;
		const files: string[] = [];
		for (const pool of await diskPools()) {
			const found = await filesOf(pool);
			refreshed &&= found.refreshed;
			files.push(...found.files.filter((n) => n.endsWith(suffix)));
		}
		return { refreshed, files };
	}

	/** Every volume of the machine pools that is exactly a backup layer, with its run id. */
	async function overlaysOfAll(): Promise<{ id: string; volume: string }[]> {
		const out: { id: string; volume: string }[] = [];
		for (const pool of await diskPools())
			for (const volume of (await filesOf(pool)).files) {
				const found = overlayIdOf(volume);
				if (found?.marker === MARKER && JOB_ID.test(found.id))
					out.push({ id: found.id, volume });
			}
		return out;
	}

	/**
	 * The file under `path`, from the file's own header: null for none, undefined when nothing can say (no pool knows the
	 * file, or the pool does not have it). A file of the machine pool is asked by its name, one elsewhere by its path, which
	 * any pool that holds it answers.
	 */
	async function fileUnder(path: string): Promise<string | null | undefined> {
		const own = vmFileAt(path);
		const at = own
			? ["--pool", own.pool, "--vol", own.volume]
			: ["--vol", path];
		const dump = () => virsh.raw(["vol-dumpxml", ...at]);
		let raw = await dump();
		if (raw.code !== 0) {
			// a file made by hand is new to its pool until that is refreshed
			await virsh.raw(["pool-refresh", "--pool", own?.pool ?? "neo-vms"]);
			raw = await dump();
		}
		if (raw.code !== 0) {
			// outside the pool of the system disk no error stops the other layers: the machine that uses the file is named as unread
			if (NO_VOLUME.test(raw.stderr) || own?.pool !== "neo-vms")
				return undefined;
			throw new NeoError(
				"UNAVAILABLE",
				`libvirt cannot say what ${basename(path)} leans on; no layer was touched`,
			);
		}
		const under = /<backingStore>\s*<path>([^<]+)<\/path>/.exec(
			raw.stdout,
		)?.[1];
		return under ? resolve(dirname(path), under) : null;
	}

	/**
	 * Every file of the machine pool that a machine uses, running or defined, or that such a file leans on, with the machine;
	 * the machines that carry a merge mark; and those with a disk whose files cannot be followed to the end, under which any
	 * layer may lie. A definition that cannot be read fails the whole answer: a layer that looks unused may be deleted, so
	 * "unused" must never mean "could not be asked".
	 */
	async function poolUse(): Promise<{
		users: Map<string, string>;
		marked: { id: string; machine: string }[];
		unread: string[];
	}> {
		/** Path to the machine that uses the file. */
		const files = new Map<string, string>();
		const marked: { id: string; machine: string }[] = [];
		const unread = new Set<string>();
		for (const { uuid, name } of await listDomainRows(virsh)) {
			for (const inactive of [false, true]) {
				const raw = await virsh.raw([
					"dumpxml",
					"--domain",
					uuid,
					...(inactive ? ["--inactive"] : []),
				]);
				if (raw.code !== 0) {
					// gone since the list was taken: it uses nothing
					if (raw.stderr.includes("failed to get domain")) continue;
					throw new NeoError(
						"UNAVAILABLE",
						`libvirt cannot say what ${name} uses; no layer was touched`,
					);
				}
				for (const d of parseDomainXml(raw.stdout).disks) {
					if (isVmDiskPool(d.pool) && d.volume)
						files.set(`${vmPoolDir(d.pool)}/${d.volume}`, name);
					if (vmFileAt(d.path)) files.set(d.path, name);
					// a file elsewhere may lean on one of the pool; a raw disk leans on nothing
					else if (!d.readonly && d.format !== "raw" && !d.backing.length) {
						if (d.path) files.set(d.path, name);
						else if (!isVmDiskPool(d.pool)) unread.add(name);
					}
					for (const b of d.backing) if (vmFileAt(b)) files.set(b, name);
				}
				const mark = inactive ? mergeMarkOf(raw.stdout) : null;
				if (mark) marked.push({ id: mark, machine: name });
			}
		}
		// The definition of a machine that is off shows no chain: each file says itself what it leans on. A file added here
		// is looked at by this loop too (a Map is walked with what is added meanwhile).
		const users = new Map<string, string>();
		for (const [path, machine] of files) {
			const own = vmFileAt(path);
			if (own) users.set(vmVolumeRef(own.pool, own.volume), machine);
			const under = await fileUnder(path);
			if (under === undefined) unread.add(machine);
			else if (under && !files.has(under)) files.set(under, machine);
		}
		return { users, marked, unread: [...unread] };
	}

	/** Deletes layer files of a run whose snapshot call is over: each only when no machine, running or defined, uses it. */
	async function dropUnused(volumes: string[]): Promise<void> {
		if (volumes.length === 0) return;
		const { users } = await poolUse();
		for (const volume of volumes)
			if (!users.has(volume)) await deleteLayer(volume);
	}

	/**
	 * Deletes the files of a run that a merge has just made useless (`merged`: the layers it merged; `keep`: those another
	 * merge finished, which are left to it and to the recovery). A file made while the pool could not be refreshed (a clone
	 * ran in it) is unknown to the pool, and only a file it knows can be deleted: it is waited for, or it would stay and look
	 * like a layer with data for good.
	 */
	async function dropMerged(
		id: string,
		merged: string[],
		keep: string[],
		giveUp?: () => boolean,
	): Promise<void> {
		for (let waited = 0; ; waited += UNSEEN_STEP_MS) {
			const { refreshed, files } = await overlaysOf(id);
			if (
				refreshed ||
				waited >= UNSEEN_MS ||
				giveUp?.() ||
				merged.every((volume) => files.includes(volume))
			)
				return await dropUnused(files.filter((f) => !keep.includes(f)));
			await wait(UNSEEN_STEP_MS);
		}
	}

	/** `backupOverlays` and, from the same look, the machines whose disk files cannot be followed. */
	async function layersNow() {
		const layers = await overlaysOfAll();
		const { users, marked, unread } = await poolUse();
		const out: {
			id: string;
			volume: string | null;
			machine: string | null;
		}[] = layers.map(({ id, volume }) => ({
			id,
			volume,
			machine: users.get(volume) ?? null,
		}));
		// a layer a definition names and the pool does not have: the machine on it is seen all the same
		const known = new Set(layers.map((l) => l.volume));
		for (const [volume, machine] of users) {
			const found = overlayIdOf(volume);
			if (
				found?.marker === MARKER &&
				JOB_ID.test(found.id) &&
				!known.has(volume)
			)
				out.push({ id: found.id, volume, machine });
		}
		// a machine that still carries the mark of a merge, with nothing left to merge
		for (const { id, machine } of marked)
			if (!out.some((o) => o.machine === machine))
				out.push({ id, volume: null, machine });
		return { layers: out, unread };
	}

	/**
	 * Whether libvirt works on a machine (a snapshot call that is still running is such work). A look at a machine's counters is
	 * a job of a split second: only one that is there at every look of several seconds counts.
	 */
	async function libvirtBusy(): Promise<boolean> {
		for (let look = 0; look < BUSY_LOOKS; look++) {
			if (!(await busyNow())) return false;
			await wait(BUSY_STEP_MS);
		}
		return true;
	}

	async function busyNow(): Promise<boolean> {
		const active = await virsh.run(["list", "--uuid"]);
		for (const uuid of active.split("\n").map((l) => l.trim())) {
			if (uuid === "") continue;
			const raw = await virsh.raw(["domcontrol", "--domain", uuid]);
			if (raw.code === 0 && raw.stdout.trim() === "ok") continue;
			// gone or stopped since the list was taken: no call runs on it
			if (
				raw.code !== 0 &&
				/failed to get domain|domain is not running/i.test(raw.stderr)
			)
				continue;
			return true;
		}
		return false;
	}

	const setMark = (ref: string, id: string) =>
		virsh.run([
			"metadata",
			"--domain",
			ref,
			"--uri",
			MERGE_URI,
			"--key",
			"neomerge",
			"--set",
			`<merge run='${id}'/>`,
			"--config",
		]);
	const clearMark = (ref: string) =>
		virsh.run([
			"metadata",
			"--domain",
			ref,
			"--uri",
			MERGE_URI,
			"--config",
			"--remove",
		]);

	/**
	 * A machine neod started for a merge goes off again. One that runs was resumed by its owner: it is theirs now. One that is
	 * off while the start's answer never came keeps its mark: libvirtd may start it yet.
	 */
	async function putBackOff(
		name: string,
		ref: string,
		started: boolean,
		startMayBePending: boolean,
	): Promise<void> {
		const state = await stateOf(ref);
		if (state !== "running") {
			if (started || state !== "stopped") {
				try {
					await virsh.run(["destroy", "--domain", ref]);
				} catch (error) {
					if ((await stateOf(ref)) !== "stopped") throw error;
				}
				if ((await stateOf(ref)) !== "stopped")
					throw new NeoError(
						"UNAVAILABLE",
						`${name} did not stop again after its disks were merged`,
					);
			} else if (startMayBePending) return;
		}
		await clearMark(ref);
	}

	/**
	 * The disks of the run `id` that sit on a layer now: the live definition, with the base behind each, and what the
	 * machine is called in a command for its owner.
	 */
	async function layered(
		ref: string,
		id: string,
		state: "stopped" | "live",
		/** The owner has the machine off: they start it before they can merge a file of theirs. */
		off = state === "stopped",
	): Promise<{ disk: ParsedDisk; base: string; as: string }[]> {
		const parsed = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref]),
		);
		// its name, or its id where a shell or virsh would misread the name
		const as =
			PLAIN_NAME.test(parsed.name) && !isAmbiguousDomainRef(parsed.name)
				? parsed.name
				: parsed.uuid;
		const suffix = `${MARKER}${id}.qcow2`;
		const found: { disk: ParsedDisk; base: string; as: string }[] = [];
		const onTop: string[] = [];
		const others: string[] = [];
		for (const disk of parsed.disks) {
			if (disk.readonly) continue;
			const top = disk.volume?.endsWith(suffix) === true;
			let under = disk.backing;
			if (
				!top &&
				!under.length &&
				state === "stopped" &&
				disk.format !== "raw" &&
				disk.path
			) {
				under = [];
				// however deep the snapshots made by hand go. A file nothing can read ends the look: the clean-up then
				// leaves every layer (`removeBackupLayer`)
				for (let at = disk.path; !at.endsWith(suffix); ) {
					const next = await fileUnder(at).catch(() => undefined);
					if (!next || under.includes(next)) break;
					under.push(next);
					at = next;
				}
			}
			const mine = top || under.some((b) => basename(b).endsWith(suffix));
			// a layer of another run is not ours to merge, and ours must not be merged around it
			if (!mine && isBkOverlay(disk.volume))
				throw new MergeRefused(
					"The disk is not exactly this backup's layer; nothing was merged",
				);
			if (!mine) {
				others.push(disk.target);
				continue;
			}
			// ours is behind the active file: a snapshot made by hand (`--disk-only`) sits on top of it
			if (!top) {
				onTop.push(disk.target);
				continue;
			}
			// the active file must be exactly the layer neod made of the file behind it, and nothing sits on top
			let base = under[0];
			// a stopped machine's definition carries no backing chain: the layer's own file names its base
			if (!base && state === "stopped")
				base = (await fileUnder(disk.path).catch(() => null)) ?? undefined;
			const expected =
				base && vmFileAt(base) && !isNeoOverlay(basename(base))
					? `${dirname(base)}/${overlayName(basename(base), id, MARKER)}`
					: null;
			if (expected === null || disk.path !== expected)
				throw new MergeRefused(
					"The disk is not exactly this backup's layer; nothing was merged",
				);
			found.push({ disk, base: base as string, as });
		}
		const [first, ...more] = onTop;
		if (first === undefined) return found;
		// every command whole and as typed in neod's Terminal; the prose stays short, Home cuts a long reason
		const start = off ? `start the machine with ${typed(`start ${as}`)}, ` : "";
		const rest = more.length ? ` (then the same with ${more.join(", ")})` : "";
		throw new OwnerStep(
			`A file of your own (a snapshot made by hand?) sits on a backup layer. In neod's Terminal ${start}merge your file with ${typed(`blockcommit ${as} ${first} --shallow --active --pivot --wait`)}${rest}, find the snapshot's name with ${typed(`snapshot-list ${as}`)} and drop it with ${typed(`snapshot-delete ${as} NAME --metadata`)}. ${others.length ? `Disks without a layer of neod's: ${others.join(", ")} (a file of yours there stays as it is). ` : ""}neod then merges its layer`,
		);
	}

	/**
	 * Whether the machine is live and its disk is on `base` itself: nothing but a pivot takes a live disk off its layer. A
	 * machine that is off shows a definition only, which somebody could have written by hand, so it proves nothing.
	 */
	async function mergedInto(
		ref: string,
		target: string,
		base: string,
	): Promise<boolean> {
		if ((await stateOf(ref)) === "stopped") return false;
		const now = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref]),
		).disks.find((d) => d.target === target);
		return now?.path === base;
	}

	/** Merges one disk's layer into `base`. */
	async function mergeDisk(
		ref: string,
		target: string,
		base: string,
	): Promise<void> {
		// a merge whose virsh was killed (the job or neod died in the middle) stays with QEMU as a job, and a second one is
		// refused: it is aborted, which is safe before the pivot (the layer still holds everything written since the snapshot)
		const job = await virsh.run(["blockjob", "--domain", ref, target, "--raw"]);
		if (job.includes("type="))
			await virsh.run(["blockjob", "--domain", ref, target, "--abort"], {
				timeoutMs: SNAPSHOT_MS,
			});
		await virsh.run(
			[
				"blockcommit",
				"--domain",
				ref,
				target,
				"--active",
				"--pivot",
				"--wait",
				// the base is named, not guessed: libvirt would take the next file of the chain, which is this one, but a
				// named base is what the checks above verified
				"--base",
				base,
			],
			{ timeoutMs: MERGE_MS },
		);
	}

	/**
	 * Merges the layers. Returns the disks another merge finished first (one of an earlier try that is still on its way, the
	 * owner by hand, a second neod): libvirt refuses then, and the machine says why, not the words of the refusal.
	 */
	async function mergeAll(
		name: string,
		ref: string,
		id: string,
		layers: { disk: ParsedDisk; base: string }[],
		overtaken?: () => void,
	): Promise<ParsedDisk[]> {
		const elsewhere: ParsedDisk[] = [];
		for (const { disk, base } of layers) {
			try {
				await mergeDisk(ref, disk.target, base);
			} catch (error) {
				if (!(await mergedInto(ref, disk.target, base).catch(() => false)))
					throw error;
				elsewhere.push(disk);
				// told now: a later disk that fails would take this list with it
				overtaken?.();
			}
		}
		domains.invalidate(name);
		const after = parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]));
		const suffix = `${MARKER}${id}.qcow2`;
		if (after.disks.some((d) => d.volume?.endsWith(suffix)))
			throw new NeoError(
				"UNAVAILABLE",
				`${name} did not return to its base disks after the merge`,
			);
		return elsewhere;
	}

	/** The definition of the next start must not name a layer any more before its file is deleted. */
	async function assertDefinitionLetGo(
		name: string,
		ref: string,
		id: string,
	): Promise<void> {
		const inactive = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
		);
		if (inactive.disks.some((d) => d.volume?.endsWith(`${MARKER}${id}.qcow2`)))
			throw new NeoError(
				"UNAVAILABLE",
				`The definition of ${name} still names the backup's layer after the merge`,
			);
	}

	return {
		async backupSnapshotSupport(name, targets) {
			assertDomainName(name);
			checkTargets(targets);
			const found = await look(name, targets);
			return found.ok
				? { ok: true }
				: {
						ok: false,
						reason: found.reason,
						...(found.leftoverId ? { leftoverId: found.leftoverId } : {}),
					};
		},

		async beginBackupSnapshot(name, idIn, targets): Promise<BackupSnapshot> {
			const id = runId(idIn);
			assertDomainName(name);
			checkTargets(targets);
			const found = await look(name, targets);
			if (!found.ok) return conflict(found.reason);
			const disks = found.disks.map((disk) => ({
				target: disk.target,
				base: disk.volume as string,
				basePath: disk.path,
				overlay: overlayName(disk.volume as string, id, MARKER),
			}));
			const pools = new Set(found.disks.map((disk) => disk.pool));
			const specs: string[] = [];
			for (const disk of disks)
				specs.push(
					"--diskspec",
					`${disk.target},snapshot=external,file=${dirname(disk.basePath)}/${disk.overlay}`,
				);
			// every other drive (CDs, disks that are not read) is left out, or libvirt tries to snapshot it too
			for (const d of found.parsed.disks)
				if (!targets.includes(d.target))
					specs.push("--diskspec", `${d.target},snapshot=no`);
			for (const cd of found.parsed.cdroms)
				specs.push("--diskspec", `${cd.target},snapshot=no`);
			const made = await ask(
				[
					"snapshot-create-as",
					"--domain",
					found.ref,
					"--name",
					`neo-bk-${id}`,
					"--disk-only",
					"--atomic",
					"--no-metadata",
					...specs,
				],
				SNAPSHOT_MS,
			);
			domains.invalidate(name);
			if (!made.ok) {
				if (made.answered) {
					// libvirt removes what it made when a snapshot fails; a stray layer would only be in the way
					await overlaysOf(id)
						.then(({ files }) => dropUnused(files))
						.catch(() => undefined);
				} else {
					// libvirtd may still be at it: wait for the switch, so that the caller can merge it now. Nothing is deleted.
					const suffix = `${MARKER}${id}.qcow2`;
					for (let waited = 0; waited < LATE_MS; waited += LATE_STEP_MS) {
						await wait(LATE_STEP_MS);
						const live = await virsh
							.run(["dumpxml", "--domain", found.ref])
							.catch(() => "");
						if (live.includes(suffix)) break;
					}
					domains.invalidate(name);
				}
				throw made.error;
			}
			// the overlays are new files in the pool
			for (const pool of pools)
				if (pool) await virsh.raw(["pool-refresh", "--pool", pool]);
			return { id, disks };
		},

		async endBackupSnapshot(name, idIn, targets, opts) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			const state = await stateOf(ref);
			const stopped = state === "stopped";
			const marked =
				mergeMarkOf(
					await virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
				) !== null;
			// neod started this machine only to merge it, and did not get to put it back
			const leftPaused = marked && state === "paused";
			let layers = await layered(
				ref,
				id,
				stopped ? "stopped" : "live",
				// a machine neod left paused is not one to start
				stopped,
			);
			// otherwise a mark means nothing any more: the machine is off, or its owner runs it
			if (marked && !leftPaused && !(stopped && layers.length > 0))
				await clearMark(ref);
			if (layers.length === 0 && !leftPaused) {
				// nothing to merge. A file of the run that is still there is left to the recovery: this call cannot know whether
				// libvirtd is finished with it
				await assertDefinitionLetGo(name, ref, id);
				domains.invalidate(name);
				return "nothing";
			}
			// an internal snapshot somebody made by hand meanwhile lives in the layer's file, and would go with it
			const as = layers[0]?.as;
			if (
				as !== undefined &&
				(
					await virsh.run(["snapshot-list", "--domain", ref, "--name"])
				).trim() !== ""
			)
				throw new OwnerStep(
					`${name} has a snapshot that was made while it was on a backup layer, and merging would throw it away. In neod's Terminal see its name with ${typed(`snapshot-list ${as}`)} and delete it with ${typed(`snapshot-delete ${as} NAME`)} (what it held is then gone; if you have just merged its file, add --metadata). neod then merges the layer`,
				);
			// asked before the merge: the caller's disks are all there, and nobody else commits one of them into its base
			let whole =
				targets?.every((t) => layers.some((l) => l.disk.target === t)) ?? true;
			if (targets && !stopped)
				for (const { disk } of layers) {
					const job = await virsh.run([
						"blockjob",
						"--domain",
						ref,
						disk.target,
						"--raw",
					]);
					if (job.includes("type=")) whole = false;
				}
			opts?.judged?.(whole);
			let failure: unknown;
			let elsewhere: ParsedDisk[] = [];
			if (stopped) {
				const info = await virsh.run(["dominfo", "--domain", ref]);
				// a start would take the saved state up, and the destroy after the merge would throw it away
				if (/^Managed save:\s+yes/m.test(info))
					throw new MergeRefused(
						`${name} has a saved state (managed save); start it once, neod then merges its disks`,
					);
				// a machine that is off cannot be merged: it starts paused (no guest code runs), merges and is destroyed again. The
				// mark goes first, so that whoever finds it paused knows that it was off
				await setMark(ref, id);
				const start = await ask(
					["start", "--domain", ref, "--paused"],
					SNAPSHOT_MS,
				);
				domains.invalidate(name);
				if (!start.ok) failure = start.error;
				else
					try {
						layers = await layered(ref, id, "live", true);
						elsewhere = await mergeAll(name, ref, id, layers, opts?.overtaken);
					} catch (error) {
						failure = error;
					}
				try {
					await putBackOff(name, ref, start.ok, !start.ok && !start.answered);
				} catch (error) {
					failure ??= error;
				}
			} else {
				try {
					elsewhere = await mergeAll(name, ref, id, layers, opts?.overtaken);
				} catch (error) {
					failure = error;
				}
				if (leftPaused)
					try {
						await putBackOff(name, ref, true, false);
					} catch (error) {
						failure ??= error;
					}
			}
			domains.invalidate(name);
			if (failure) throw failure;
			await assertDefinitionLetGo(name, ref, id);
			// the merge is done, whatever the clean-up meets (another machine libvirt cannot describe): a file that stays is the
			// recovery's
			const refOf = (disk: ParsedDisk): string => {
				const at = vmFileAt(disk.path);
				return at ? vmVolumeRef(at.pool, at.volume) : basename(disk.path);
			};
			const theirs = elsewhere.map(refOf);
			await dropMerged(
				id,
				layers
					.map(({ disk }) => refOf(disk))
					.filter((file) => !theirs.includes(file)),
				theirs,
				opts?.giveUp,
			).catch(() => undefined);
			domains.invalidate(name);
			// somebody else wrote into a file the caller read, or may have: when their merge began cannot be told
			return whole && !(targets && theirs.length > 0) ? "merged" : "part";
		},

		async backupOverlayBytes(name, idIn) {
			const id = runId(idIn);
			assertDomainName(name);
			const ref = await domainRef(virsh, name);
			const parsed = parseDomainXml(
				await virsh.run(["dumpxml", "--domain", ref]),
			);
			const suffix = `${MARKER}${id}.qcow2`;
			let total = 0;
			for (const disk of parsed.disks) {
				if (!disk.volume?.endsWith(suffix)) continue;
				const out = await virsh.run([
					"domblkinfo",
					"--domain",
					ref,
					disk.target,
				]);
				const match = /^Allocation:\s+(\d+)/m.exec(out);
				if (!match?.[1])
					throw new NeoError(
						"INTERNAL",
						"libvirt did not report the size of the backup layer",
					);
				total += Number(match[1]);
			}
			return total;
		},

		async backupOverlays() {
			return (await layersNow()).layers;
		},

		backupLayers: layersNow,

		async backupLayerVolumes() {
			// `raw` throughout: a refused refresh leaves the list libvirt has, and `vol-dumpxml` looks at the file itself
			const sizes = await Promise.all(
				(await overlaysOfAll()).map(async ({ volume }) => {
					const unread = { volume, allocationBytes: null };
					const at = vmVolumeOfRef(volume);
					try {
						const raw = await virsh.raw([
							"vol-dumpxml",
							"--pool",
							at.pool,
							"--vol",
							at.volume,
						]);
						if (raw.code !== 0)
							return NO_VOLUME.test(raw.stderr) ? null : unread;
						const { allocationBytes } = parseVolumeXml(raw.stdout);
						return { volume, allocationBytes };
					} catch {
						return unread;
					}
				}),
			);
			return sizes.filter((s) => s !== null);
		},

		async removeBackupLayer(volume, opts) {
			const found = overlayIdOf(volume);
			const at = vmVolumeOfRef(volume);
			if (
				found?.marker !== MARKER ||
				!JOB_ID.test(found.id) ||
				!IsoName.safeParse(at.volume).success
			)
				throw new NeoError("INVALID", "That is not the layer of a backup");
			await virsh.raw(["pool-refresh", "--pool", at.pool]);
			const empty = isEmptyLayer(await deps.readHead(at.pool, at.volume));
			// asked in this order: a call that switches a disk to the file is either still at work, or a definition names it
			if (empty && (await libvirtBusy())) return "busy";
			const { users, unread } = await poolUse();
			if (users.has(volume)) return "used";
			// a file that cannot be followed may lean on this layer: it is not removed, and not called unused either
			if (unread.length) return { unread };
			if (!empty) return "data";
			if (!opts.remove) return "empty";
			await deleteLayer(volume);
			return "removed";
		},
	};
}
