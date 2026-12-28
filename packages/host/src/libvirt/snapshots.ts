import {
	NeoError,
	type Snapshot,
	SnapshotName,
	VM_DISK_POOLS,
	type VmPoolName,
	vmPoolDir,
	vmVolumeRef,
} from "@neo/shared";
import { XMLParser } from "fast-xml-parser";
import { isExecTimeout } from "../exec.js";
import type { VmDriver, VmEvent } from "../ports.js";
import { type Domains, domainRef } from "./domains.js";
import { type ParsedCdrom, POOL_DIRS } from "./parse.js";

/** The folder of every pool a disk can be named by. */
const DISK_DIRS: Record<string, string> = {
	...POOL_DIRS,
	...Object.fromEntries(VM_DISK_POOLS.map((pool) => [pool, vmPoolDir(pool)])),
};

import { snapshotSupport } from "./snapshot-support.js";
import type { Virsh } from "./virsh.js";
import { editDomain, stripBackingStore } from "./xml/edit.js";

type SnapshotMethods = Pick<
	VmDriver,
	"snapshots" | "createSnapshot" | "revertSnapshot" | "deleteSnapshot"
> & {
	/** The kinds of the snapshots a machine has, for `snapshotSupport` (one cheap question in the usual case). */
	kinds(ref: string): Promise<Array<Pick<Snapshot, "kind">>>;
	/** How many snapshots the machine has, of either kind (the badge on the Snapshots tab). */
	count(ref: string): Promise<number>;
};

/** libvirt names the overlay a revert creates after the epoch second: two reverts in one second collide (L9). */
const REVERT_SPACING_MS = 1_100;
const NON_LEAF =
	"Delete the newer snapshots of this branch first, or roll back to another snapshot first";

const LIST_CONCURRENCY = 4;
const MAX_DESCRIPTION = 500;

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	parseAttributeValue: false,
	parseTagValue: false,
	// A description keeps its spaces and line breaks.
	trimValues: false,
});

type Node = Record<string, unknown>;
const asNode = (value: unknown): Node =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Node)
		: {};
const text = (value: unknown): string => {
	if (typeof value === "string") return value;
	const inner = asNode(value)["#text"];
	return typeof inner === "string" ? inner : "";
};
const attr = (node: unknown, name: string): string | null => {
	const value = asNode(node)[`@_${name}`];
	return typeof value === "string" ? value : null;
};

const STATES: Record<string, Snapshot["state"]> = {
	running: "running",
	blocked: "running",
	paused: "paused",
	pmsuspended: "paused",
	crashed: "paused",
	shutoff: "shutoff",
	nostate: "shutoff",
	"disk-snapshot": "disk-snapshot",
};

/** One `snapshot-dumpxml` document. `current` is the name `snapshot-current` printed, if any. */
export function parseSnapshotXml(
	xml: string,
	current: string | null,
): Snapshot {
	let root: Node;
	try {
		root = asNode(asNode(parser.parse(xml)).domainsnapshot);
	} catch {
		throw new NeoError(
			"INTERNAL",
			"libvirt returned a snapshot that cannot be read",
		);
	}
	const name = text(root.name).trim();
	if (!name)
		throw new NeoError(
			"INTERNAL",
			"libvirt returned a snapshot without a name",
		);
	const state = STATES[text(root.state).trim()] ?? "shutoff";
	const memory = attr(root.memory, "snapshot");
	const diskEntries = asNode(root.disks).disk;
	const disks = Array.isArray(diskEntries)
		? diskEntries
		: diskEntries
			? [diskEntries]
			: [];
	const external =
		memory === "external" ||
		disks.some((d) => attr(d, "snapshot") === "external");
	const parent = text(asNode(root.parent).name).trim();
	const seconds = Number(text(root.creationTime).trim());
	return {
		name: name as Snapshot["name"],
		description: text(root.description),
		createdAt: Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0,
		state,
		includesMemory:
			memory === "internal" || memory === "external" || state === "running",
		kind: external ? "external" : "internal",
		parent: parent ? (parent as Snapshot["name"]) : null,
		current: name === current,
		sizeBytes: null,
		memoryBytes: null,
	};
}

function snapshotName(name: string): string {
	if (!SnapshotName.safeParse(name).success)
		throw new NeoError("INVALID", "Invalid snapshot name");
	return name;
}

function description(value: string): string {
	if (
		value.length > MAX_DESCRIPTION ||
		/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.replaceAll("\n", ""))
	)
		throw new NeoError("INVALID", "Invalid snapshot description");
	return value;
}

const lines = (output: string): string[] =>
	output
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");

/**
 * A live snapshot writes the RAM of the guest into its disk while it is paused, and a revert reads it back: with
 * 16 GiB that takes minutes, not seconds. These commands get hours, not the 60 s of an ordinary call.
 */
const SNAPSHOT_MS = 2 * 3_600_000;

export interface SnapshotTiming {
	/** After a virsh call was stopped on its timeout: how long libvirt is given to finish, and how often it is asked. */
	settleMs: number;
	pollMs: number;
	sleep: (ms: number) => Promise<void>;
	/** The clock the grace period is measured on: elapsed time, not a count of polls (a hung libvirtd makes a poll slow). */
	now: () => number;
	/** The time limit of one question asked while waiting. */
	probeMs: number;
}

const DEFAULT_TIMING: SnapshotTiming = {
	settleMs: 15 * 60_000,
	pollMs: 5_000,
	sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	now: () => Date.now(),
	probeMs: 15_000,
};

export function createSnapshots(
	virsh: Virsh,
	domains: Domains,
	caps: { tpmLiveSnapshots: boolean },
	timing: SnapshotTiming = DEFAULT_TIMING,
	/** `setCdrom` puts a library CD back after a revert; `volumes` tells whether a snapshot's memory file is there already. */
	media?: {
		setCdrom: VmDriver["setCdrom"];
		volumes?: VmDriver["volumes"];
	},
	/** Where a notice for the machine's Logs tab goes (a CD that could not be put back). */
	notify?: (event: Extract<VmEvent, { type: "notice" }>) => void,
): SnapshotMethods {
	/** When the last revert of each machine ended (L9: never two in one second). */
	const lastRevert = new Map<string, number>();

	/**
	 * Runs a slow virsh command. Should it be stopped on its timeout anyway, libvirtd carries on with the work, so a
	 * failure is not reported while it does: `finished` is asked until it says yes (success) or the grace period is over.
	 */
	async function slow(
		argv: string[],
		what: string,
		finished: () => Promise<boolean>,
	): Promise<void> {
		try {
			await virsh.run(argv, { timeoutMs: SNAPSHOT_MS });
			return;
		} catch (error) {
			if (!isExecTimeout(error)) throw error;
		}
		// A deadline, not a number of rounds: with libvirtd hung every question runs into its own time limit.
		const until = timing.now() + timing.settleMs;
		while (timing.now() < until) {
			await timing.sleep(timing.pollMs);
			if (await finished().catch(() => false)) return;
		}
		throw new NeoError(
			"CONFLICT",
			`libvirt is still ${what}; wait for it to finish and check the snapshot list before trying again`,
		);
	}

	async function currentOf(
		ref: string,
		timeoutMs?: number,
	): Promise<string | null> {
		// A machine without a current snapshot answers with an error.
		const result = await virsh.raw(
			["snapshot-current", "--domain", ref, "--name"],
			timeoutMs === undefined ? undefined : { timeoutMs },
		);
		if (result.code !== 0) return null;
		return lines(result.stdout)[0] ?? null;
	}

	async function read(
		ref: string,
		snapshot: string,
		current: string | null,
	): Promise<Snapshot> {
		return parseSnapshotXml(
			await virsh.run([
				"snapshot-dumpxml",
				"--domain",
				ref,
				"--snapshotname",
				snapshot,
			]),
			current,
		);
	}

	/** Whether libvirt has no job running on the domain (a domain that is not running has none). */
	async function idle(ref: string): Promise<boolean> {
		const result = await virsh.raw(["domcontrol", "--domain", ref], {
			timeoutMs: timing.probeMs,
		});
		if (!(result.code !== 0 || /^ok\b/m.test(result.stdout))) return false;
		// libvirt pauses the guest for the length of a live snapshot (reason "snapshot").
		const state = await virsh.raw(["domstate", "--domain", ref, "--reason"], {
			timeoutMs: timing.probeMs,
		});
		return !/paused \(snapshot\)/.test(state.stdout);
	}

	/**
	 * Whether libvirt has written the snapshot: its description can be read and carries a state. A domain that is not
	 * running has no job to ask about (`idle` is always true for it), so this is what tells a snapshot that is still
	 * being made from one that is finished.
	 */
	async function written(ref: string, snapshot: string): Promise<boolean> {
		const result = await virsh.raw(
			["snapshot-dumpxml", "--domain", ref, "--snapshotname", snapshot],
			{ timeoutMs: timing.probeMs },
		);
		return result.code === 0 && /<state>/.test(result.stdout);
	}

	async function names(ref: string, timeoutMs?: number): Promise<string[]> {
		return lines(
			await virsh.run(
				["snapshot-list", "--domain", ref, "--name", "--topological"],
				timeoutMs === undefined ? undefined : { timeoutMs },
			),
		);
	}

	/**
	 * The kinds of the snapshots of a machine. `internal` is only asked when there are external ones (to see a mix). A
	 * failed question is not guessed away: "no snapshots" would let an internal one be made on top of external ones.
	 */
	async function kinds(ref: string): Promise<Array<Pick<Snapshot, "kind">>> {
		const external = lines(
			await virsh.run([
				"snapshot-list",
				"--domain",
				ref,
				"--name",
				"--external",
			]),
		);
		if (external.length === 0) return [];
		const internal = lines(
			await virsh.run([
				"snapshot-list",
				"--domain",
				ref,
				"--name",
				"--internal",
			]),
		);
		return [
			{ kind: "external" as const },
			...(internal.length > 0 ? [{ kind: "internal" as const }] : []),
		];
	}

	async function count(ref: string): Promise<number> {
		return lines(await virsh.run(["snapshot-list", "--domain", ref, "--name"]))
			.length;
	}

	/**
	 * Makes the machine's disks plain files in its definition. A disk that names a pool volume cannot be reverted to an
	 * external snapshot ("source disk is not a regular file"); the snapshot keeps the definition as it was taken.
	 */
	async function useFileDisks(
		name: string,
		ref: string,
		running: boolean,
	): Promise<void> {
		const volumeDisk = /<disk type='volume' device='disk'/;
		const xml = await virsh.run(["dumpxml", "--domain", ref, "--inactive"]);
		if (volumeDisk.test(xml)) {
			const edited = stripBackingStore(
				editDomain(xml, (doc) => doc.setDiskFiles(DISK_DIRS)),
			);
			await virsh.run(["define", "--file", "/dev/stdin"], { input: edited });
			domains.invalidate(name);
		}
		// A running machine keeps the disks it was started with; the snapshot would carry them and could not be reverted.
		if (
			running &&
			volumeDisk.test(await virsh.run(["dumpxml", "--domain", ref]))
		)
			throw new NeoError(
				"CONFLICT",
				`Shut down ${name} and start it again once, then take the snapshot (its disks were defined by an older version)`,
			);
	}

	/** Whether the guest agent answers a ping (then a disk-only snapshot of a running machine is quiesced). */
	async function agentAnswers(ref: string): Promise<boolean> {
		const result = await virsh.raw(
			["qemu-agent-command", "--domain", ref, '{"execute":"guest-ping"}'],
			{ timeoutMs: timing.probeMs },
		);
		return result.code === 0;
	}

	async function waitOutRevertSecond(ref: string): Promise<void> {
		const last = lastRevert.get(ref);
		if (last === undefined) return;
		const wait = last + REVERT_SPACING_MS - timing.now();
		if (wait > 0) await timing.sleep(wait);
	}

	const mediaFlags = (active: boolean) => [
		"--config",
		...(active ? ["--live"] : []),
	];

	/** Puts a CD back after a revert: a library image goes through `setCdrom`, anything else by its path. */
	async function insertMedia(
		name: string,
		ref: string,
		cd: ParsedCdrom,
		active: boolean,
	): Promise<void> {
		if (cd.image && media) {
			await media.setCdrom(name, cd.target, cd.image);
			return;
		}
		if (!cd.path) return;
		await virsh.run([
			"change-media",
			"--domain",
			ref,
			"--path",
			cd.target,
			"--update",
			"--source",
			cd.path,
			...mediaFlags(active),
			"--force",
		]);
	}

	/**
	 * Takes the CDs out (config and, for a running machine, live). libvirt checks every disk in the definition a snapshot
	 * stores, and cannot revert one that names a pool volume; a revert also makes an overlay next to every CD image (L9).
	 * CDs that neo defines are plain files (`cdromDeviceXml`), which fixes the first problem: creating a snapshot leaves
	 * them in (`only: "volume"`: just a CD with a volume source, a machine made before that or a NAS image, is taken out).
	 * The second problem remains for every CD (found on the real host in 2c.0): a revert with a file CD inserted still
	 * puts an overlay on the ISO and points the drive at it, so a revert takes out every CD that has media.
	 * Returns what it took out, for `restoreMedia`.
	 */
	async function ejectMedia(
		ref: string,
		cdroms: ParsedCdrom[],
		active: boolean,
		only: "volume" | "all",
	): Promise<ParsedCdrom[]> {
		const ejected: ParsedCdrom[] = [];
		for (const cd of cdroms.filter(
			(c) => (only === "all" || c.volumeSource) && (c.image || c.path),
		)) {
			try {
				await virsh.run([
					"change-media",
					"--domain",
					ref,
					"--path",
					cd.target,
					"--eject",
					...mediaFlags(active),
					"--force",
				]);
				ejected.push(cd);
			} catch {
				// The work goes on; a stray overlay is cleaned up with the machine.
			}
		}
		return ejected;
	}

	/** Puts the CDs back, in whatever state the machine is in now. */
	async function restoreMedia(
		name: string,
		ref: string,
		ejected: ParsedCdrom[],
	): Promise<void> {
		if (ejected.length === 0) return;
		domains.invalidate(name);
		const after = await domains.getDomain(name).catch(() => null);
		const active = after !== null && after.state !== "stopped";
		for (const cd of ejected)
			await insertMedia(name, ref, cd, active).catch((error: unknown) => {
				// The machine is left with an empty drive: say so, in the Logs tab, instead of swallowing it.
				const what = cd.image?.volume ?? cd.path ?? "the image";
				const why = error instanceof Error ? error.message.slice(0, 160) : "";
				notify?.({
					type: "notice",
					name,
					code: "cdrom.reinsert-failed",
					message: `Could not put ${what} back into drive ${cd.target} after the snapshot; insert it again${why ? ` (${why})` : ""}`,
				});
			});
		domains.invalidate(name);
	}

	return {
		kinds,
		count,

		async snapshots(name) {
			const ref = await domainRef(virsh, name);
			const [list, current] = await Promise.all([names(ref), currentOf(ref)]);
			const out: (Snapshot | null)[] = new Array(list.length).fill(null);
			let next = 0;
			const worker = async (): Promise<void> => {
				for (;;) {
					const i = next++;
					const snapshot = list[i];
					if (snapshot === undefined) return;
					try {
						out[i] = await read(ref, snapshot, current);
					} catch (error) {
						// Deleted between the list and the read.
						if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
							throw error;
					}
				}
			};
			await Promise.all(
				Array.from({ length: Math.min(LIST_CONCURRENCY, list.length) }, worker),
			);
			return out.filter((s): s is Snapshot => s !== null);
		},

		async createSnapshot(name, input, opts) {
			const snapshot = snapshotName(input.snapshot);
			const text = description(input.description);
			const ref = await domainRef(virsh, name);
			const data = await domains.getDomain(name);
			if (!data)
				throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
			const support = snapshotSupport(
				data.parsed,
				data.state,
				caps,
				await kinds(ref),
			);
			const allowance =
				data.state === "stopped" ? support.offline : support.live;
			if (!allowance.allowed)
				throw new NeoError(
					"CONFLICT",
					allowance.reason ?? "This machine cannot be snapshotted",
				);
			if ((await names(ref)).includes(snapshot))
				throw new NeoError(
					"CONFLICT",
					`A snapshot named ${snapshot} already exists`,
				);
			const running = data.state !== "stopped";
			let how: string[] = [];
			/** The files of the pool the snapshot makes (claimed before libvirt makes them). */
			const made: string[] = [];
			const pools = new Set<VmPoolName>();
			let memory: { pool: VmPoolName; file: string } | null = null;
			if (support.strategy === "external") {
				await useFileDisks(name, ref, running);
				// L9: every writable disk gets an overlay next to it, CDs and read-only disks none.
				const withMemory = running && input.memory;
				if (withMemory && !support.live.memoryOptional)
					throw new NeoError(
						"CONFLICT",
						`${name} cannot save its memory (its clipboard channel stops QEMU from doing so); take the snapshot without memory`,
					);
				const specs: string[] = [];
				for (const disk of data.parsed.disks) {
					if (disk.readonly)
						specs.push("--diskspec", `${disk.target},snapshot=no`);
					else {
						// `support` allows an external snapshot only when each of these lies in a pool of machine disks
						const pool = disk.pool as VmPoolName;
						const overlay = `${(disk.volume ?? "").replace(/\.[^.]*$/, "")}.${snapshot}.qcow2`;
						made.push(vmVolumeRef(pool, overlay));
						pools.add(pool);
						specs.push(
							"--diskspec",
							`${disk.target},snapshot=external,file=${vmPoolDir(pool)}/${overlay}`,
						);
					}
				}
				for (const cd of data.parsed.cdroms)
					specs.push("--diskspec", `${cd.target},snapshot=no`);
				// the memory goes where the first disk of the machine is
				const memoryPool = [...pools][0] ?? "neo-vms";
				const memoryFile = `${name}.${snapshot}.mem`;
				if (withMemory) {
					made.push(vmVolumeRef(memoryPool, memoryFile));
					memory = { pool: memoryPool, file: memoryFile };
				}
				how = withMemory
					? [
							"--memspec",
							`file=${vmPoolDir(memoryPool)}/${memoryFile},snapshot=external`,
							...specs,
						]
					: [
							"--disk-only",
							...(running && (await agentAnswers(ref)) ? ["--quiesce"] : []),
							...specs,
						];
			}
			if (made.length > 0) await opts?.claim?.(made);
			// libvirt refuses an overlay file that is there already, but not a memory file: that one has to be new too (whoever wrote it)
			if (memory && media?.volumes) {
				const { pool, file } = memory;
				if ((await media.volumes(pool)).some((v) => v.name === file))
					throw new NeoError(
						"CONFLICT",
						`The file ${file} is already there; remove it before this snapshot is taken`,
					);
			}
			const ejected =
				support.strategy === "external"
					? await ejectMedia(ref, data.parsed.cdroms, running, "volume")
					: [];
			try {
				// Internal snapshots of a running machine carry its RAM whatever `input.memory` says (L8).
				await slow(
					[
						"snapshot-create-as",
						"--domain",
						ref,
						"--name",
						snapshot,
						...(text === "" ? [] : ["--description", text]),
						"--atomic",
						...how,
					],
					"taking the snapshot",
					// Listed is not done: libvirt adds the snapshot to its list before it writes anything, and removes it again
					// when the work fails. Only a domain without a job (and not paused for the snapshot) has finished.
					async () =>
						(await names(ref, timing.probeMs)).includes(snapshot) &&
						(await idle(ref)) &&
						(await written(ref, snapshot)),
				);
			} finally {
				await restoreMedia(name, ref, ejected);
			}
			// No event follows a snapshot (L7). The overlays and the memory file are new files in the pool.
			domains.invalidate(name);
			for (const pool of pools)
				await virsh
					.run(["pool-refresh", "--pool", pool])
					.catch(() => undefined);
			return read(ref, snapshot, await currentOf(ref));
		},

		async revertSnapshot(name, snapshotIn) {
			const snapshot = snapshotName(snapshotIn);
			const ref = await domainRef(virsh, name);
			const external = lines(
				await virsh.run([
					"snapshot-list",
					"--domain",
					ref,
					"--name",
					"--external",
				]),
			).includes(snapshot);
			const revert = () =>
				slow(
					[
						"snapshot-revert",
						"--domain",
						ref,
						"--snapshotname",
						snapshot,
						...(running ? ["--running"] : []),
					],
					"restoring the snapshot",
					// The snapshot becomes the current one when the revert is done; before that libvirt refuses a second job.
					async () =>
						(await currentOf(ref, timing.probeMs)) === snapshot &&
						(await idle(ref)),
				);
			let running = false;
			if (!external) {
				await revert();
				domains.invalidate(name);
				return;
			}

			// L9: a revert leaves the machine shut off unless asked, makes an overlay for every CD image it finds (so the
			// CDs are ejected first and put back after), and needs a second of its own.
			const before = await domains.getDomain(name);
			if (!before)
				throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
			const wasActive = before.state !== "stopped";
			const withMemory = (await read(ref, snapshot, null)).includesMemory;
			running = withMemory || wasActive;
			const ejected = await ejectMedia(
				ref,
				before.parsed.cdroms,
				wasActive,
				"all",
			);
			domains.invalidate(name);
			await waitOutRevertSecond(ref);
			try {
				await revert();
			} finally {
				lastRevert.set(ref, timing.now());
				await restoreMedia(name, ref, ejected);
			}
		},

		async deleteSnapshot(name, snapshotIn) {
			const snapshot = snapshotName(snapshotIn);
			const ref = await domainRef(virsh, name);
			try {
				await slow(
					["snapshot-delete", "--domain", ref, "--snapshotname", snapshot],
					"deleting the snapshot",
					async () =>
						!(await names(ref, timing.probeMs)).includes(snapshot) &&
						(await idle(ref)),
				);
			} catch (error) {
				// libvirt: "deletion of active external snapshot that is not a leaf snapshot is not supported" (L9).
				if (
					error instanceof NeoError &&
					/not a leaf|non-leaf/i.test(error.message)
				)
					throw new NeoError("CONFLICT", NON_LEAF);
				throw error;
			}
			domains.invalidate(name);
		},
	};
}
