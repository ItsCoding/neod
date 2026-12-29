import { type BoxId, type Machine, NeoError } from "@neo/shared";
import { parseDomainXml } from "../libvirt/parse.js";
import type { DomainStats, HelperClient, VmDriver, VmEvent } from "../ports.js";
import type { BoxConnection } from "./connection.js";

// One VM driver for every box. A list merges the machines of box 1 and of the boxes that are adopted, each with its box; a call with a
// machine name goes to the box that owns the machine; a call about a pool or a volume with no box named means box 1 (`on(box)` names
// one). With no box adopted every call goes straight to box 1's driver, so nothing changes for a server that has only itself.
//
// A machine can be known by one box only: `define` and `defineXml` refuse a name that another box has (or had, while that box is away:
// the last list of every box is kept, in memory and through `OfflineMachines`).
//
// A machine that is defined on two boxes at once (the same UUID: a box that was called gone for good came back with its copy, a restore,
// a definition made by hand) is started on neither, and is not deleted by its name: a call by name would reach one of them by chance. The
// owner chooses on Home which one to keep ("Settle", which works per box). A box that is away counts by its last list.

export interface BoxedVmDriver extends VmDriver {
	/** The driver of one box. Pool and volume calls must say which box (here); calls with a machine name may use either. */
	on(box: BoxId): VmDriver;
	/** The box a machine lives on; NOT_FOUND when no box has it. */
	boxOf(machine: string): Promise<BoxId>;
	/**
	 * CONFLICT when another box than `target` has (or had when it was last there) a machine of this name; UNAVAILABLE when a box
	 * cannot be asked and nothing is known of its machines. An error of a box is never read as "the name is free".
	 */
	assertNameFree(name: string, target: BoxId): Promise<void>;
}

/** The last list of the machines of each box, kept across restarts (the database), for a box that is away. */
export interface OfflineMachines {
	load(box: BoxId): Machine[];
	/**
	 * Whether a list of this box is stored at all (an empty stored list counts). Without it nothing is known of a box until it answers,
	 * unless its stored list has machines.
	 */
	has?(box: BoxId): boolean;
	save(box: BoxId, machines: Machine[]): void;
	forget(box: BoxId): void;
}

/** What the composite needs to know of the link to a box. */
export interface BoxLinkInfo {
	/** The words for the owner when the box is away: "<name> is offline". */
	name: string;
	/** Calls `callback` when the box comes or goes (the machine lists are asked again then). Returns the way to stop. */
	onChange(callback: () => void): () => void;
	/** Whether the box is connected now and takes every operation. Absent (a test's link): taken to be so. */
	online?(): boolean;
}

export interface CompositeVm extends BoxedVmDriver {
	/** Adds a box: its machines show up in the lists, and its driver answers the calls of its machines. */
	attach(
		box: BoxId,
		driver: VmDriver,
		link: BoxLinkInfo,
		helper?: HelperClient,
	): () => void;
	/** The neo-helper of a box, for job code that works on its machines (the helper operations the agent passes on). */
	helperOf(box: BoxId): HelperClient;
	/** Takes a box away (it was removed): its machines leave the lists and its last list is forgotten. */
	detach(box: BoxId): void;
	/** The boxes that are attached (not box 1). */
	boxes(): BoxId[];
	/** The name the owner gave a box, when it is attached. */
	nameOf(box: BoxId): string | undefined;
	/** Whether the link to an attached box is down (offline, or on another release): by the connection, not by an error. */
	away(box: BoxId): boolean;
	/** The machines a box had when it was last asked (empty for a box that is not attached): what a removal checks. */
	known(box: BoxId): Machine[];
	/**
	 * The owner said a box that is gone for good does not have this machine any more: the machine (by name or UUID) is no longer held by
	 * that box's last list (what "Settle this move" does before it defines the original on another box). Nothing is asked of the box; the
	 * caller makes sure it is offline, and its next answer is the truth again. Returns how to put the entries back (a settle that failed).
	 */
	forgetKnown(box: BoxId, machine: { name: string; uuid: string }): () => void;
	/** Where the last lists are kept; set once the database is there (a list that was stored is read when its box is attached). */
	setOfflineStore(store: OfflineMachines): void;
	/** Where a box's failures are told (once for each time it starts to fail, not on every list). */
	setLog(log: (message: string) => void): void;
}

interface Attached {
	driver: VmDriver;
	link: BoxLinkInfo;
	helper: HelperClient | null;
	offLink: () => void;
	/** The last list that box gave (or the stored one), and whether it is the answer of a box that is there now. */
	last: Machine[];
	fresh: boolean;
	/** Whether a list of this box is known at all: it answered once, or one was stored. A name check on an unknown box is refused. */
	known: boolean;
	/** Names made through this driver since the last list: they count as taken although the list does not have them yet. */
	added: Map<string, number>;
	/** Why the box's last attempt to list failed (null when it answers). Set once per failure, so the log gets one line. */
	failing: string | null;
	/** The list that is being asked of the box now: a slow box is asked once, not once per poll. */
	listing: Promise<void> | null;
	/** When the list that is being asked now was asked (ms): a box is called away only when it has been silent twice the limit. */
	askedAt: number;
	/** How often a machine was made or removed on the box through this driver: a list asked before the last time is old news. */
	changes: number;
}

/** How long a list waits for a box before that box counts as away for it (its machines stay as they were). */
const LIST_TIMEOUT_MS = 5000;

/** The answer of `work`, or UNAVAILABLE when it has not come within `ms` (the work itself is left to end on its own). */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() =>
				reject(new NeoError("UNAVAILABLE", "The box did not answer in time")),
			ms,
		);
		timer.unref?.();
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** The name inside a domain XML (a definition that cannot be read has none and is the driver's to refuse). */
function nameOfXml(xml: string): string | null {
	try {
		return parseDomainXml(xml).name;
	} catch {
		return null;
	}
}

export function createCompositeVm(o: {
	local: VmDriver;
	offline?: OfflineMachines;
	log?: (message: string) => void;
	listTimeoutMs?: number;
}): CompositeVm {
	const local = o.local;
	let offline = o.offline;
	let log = o.log ?? (() => {});
	const listTimeoutMs = o.listTimeoutMs ?? LIST_TIMEOUT_MS;
	const attached = new Map<BoxId, Attached>();
	/** Which box each machine was last seen on. A hint only: a call that finds the machine gone asks again. */
	const owners = new Map<string, BoxId>();
	/** Orders the names made through this driver against the lists that were asked (a list answers for what existed when it was asked). */
	let seq = 0;
	const listeners = new Set<(e: VmEvent) => void>();
	const subscriptions = new Map<
		(e: VmEvent) => void,
		Map<string, () => void>
	>();

	const emit = (event: VmEvent): void => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// a broken listener must not stop the others
			}
		}
	};

	const subscribe = (
		listener: (e: VmEvent) => void,
		key: string,
		driver: VmDriver,
	): void => {
		const mine = subscriptions.get(listener);
		if (!mine || mine.has(key)) return;
		mine.set(key, driver.watch(listener));
	};

	const driverOf = (box: BoxId): VmDriver => {
		if (box === "local") return local;
		const found = attached.get(box);
		if (!found) throw new NeoError("NOT_FOUND", "There is no such box");
		return found.driver;
	};

	/** The box to ask for a machine: the one it was seen on, else the one that has it; null when no box says so. */
	async function resolve(name: string): Promise<BoxId | null> {
		const hint = owners.get(name);
		if (hint && (hint === "local" || attached.has(hint))) return hint;
		if (await local.get(name).catch(() => null)) {
			owners.set(name, "local");
			return "local";
		}
		for (const [box, entry] of attached) {
			const found = await entry.driver.get(name).catch(() => null);
			if (found) {
				owners.set(name, box);
				return box;
			}
			// a box that is away may still be where the machine was last seen
			if (entry.last.some((m) => m.name === name)) {
				owners.set(name, box);
				return box;
			}
		}
		return null;
	}

	/** Runs a call on the driver of the box that owns `name`; a name no box has goes to box 1, whose answer is the one that always was. */
	async function byName<T>(
		name: string,
		fn: (d: VmDriver) => Promise<T>,
	): Promise<T> {
		if (attached.size === 0) return await fn(local);
		const box = (await resolve(name)) ?? "local";
		try {
			return await fn(driverOf(box));
		} catch (error) {
			// the hint was old (the machine is gone from that box): forget it and ask the boxes again, once
			if (
				error instanceof NeoError &&
				error.code === "NOT_FOUND" &&
				owners.get(name) === box
			) {
				owners.delete(name);
				const again = (await resolve(name)) ?? "local";
				if (again !== box) return await fn(driverOf(again));
			}
			throw error;
		}
	}

	/**
	 * A name that another box has (or had when it was last there) is not free for a machine of `target`. An error is never read as
	 * "free": a box that cannot be asked is judged by its last known list and the names made since, and refused when nothing is known.
	 */
	async function assertNameFree(name: string, target: BoxId): Promise<void> {
		if (attached.size === 0) return;
		const taken = () =>
			new NeoError(
				"CONFLICT",
				`A machine named ${name} already exists on another box`,
			);
		const boxes: BoxId[] = ["local", ...attached.keys()];
		for (const box of boxes) {
			if (box === target) continue;
			if (box === "local") {
				const found = await local.get(name).catch((error: unknown) => {
					if (error instanceof NeoError && error.code === "NOT_FOUND")
						return null;
					throw new NeoError(
						"UNAVAILABLE",
						"Could not check whether the name is free on box 1",
					);
				});
				if (found) throw taken();
				continue;
			}
			const entry = attached.get(box) as Attached;
			let found = false;
			try {
				found = (await within(entry.driver.get(name), listTimeoutMs)) !== null;
			} catch (error) {
				if (!(error instanceof NeoError && error.code === "NOT_FOUND")) {
					// the box cannot say: its last list decides, and without one the name cannot be checked
					if (!entry.known)
						throw new NeoError(
							"UNAVAILABLE",
							`${entry.link.name} cannot be asked and its machines are not known, so the name ${name} cannot be checked; try again when it is back`,
						);
				}
			}
			if (
				found ||
				entry.added.has(name) ||
				entry.last.some((m) => m.name === name)
			)
				throw taken();
		}
	}

	/** The box has a machine of this name now (made through this driver), or has not any more. */
	function noted(box: BoxId, name: string, present: boolean): void {
		if (box === "local") return;
		const entry = attached.get(box);
		if (!entry) return;
		// the request that is out may have been answered before the change: the next list asks again
		entry.changes += 1;
		entry.listing = null;
		if (present) entry.added.set(name, ++seq);
		else {
			entry.added.delete(name);
			entry.last = entry.last.filter((m) => m.name !== name);
		}
	}

	/** The box has no machine of this name any more. */
	function gone(box: BoxId, name: string): void {
		if (owners.get(name) === box) owners.delete(name);
		noted(box, name, false);
	}

	/**
	 * For a removal that fails: a box that says it has no such machine has none (an earlier answer may have been lost), so the name is
	 * forgotten too. The error is passed on.
	 */
	const goneFrom =
		(box: BoxId, name: string) =>
		(error: unknown): never => {
			if (error instanceof NeoError && error.code === "NOT_FOUND")
				gone(box, name);
			throw error;
		};

	const tagLocal = (m: Machine): Machine => ({ ...m, box: "local" });

	/** What a box said of its machines. */
	function answered(
		box: BoxId,
		entry: Attached,
		fresh: Machine[],
		asked: number,
	): void {
		const wasFailing = entry.failing !== null;
		const same =
			entry.known && JSON.stringify(fresh) === JSON.stringify(entry.last);
		entry.last = fresh;
		entry.fresh = true;
		entry.known = true;
		entry.failing = null;
		// A name made while this list was on its way may not be in it yet: only the names the list had its chance to see are let go.
		for (const [name, at] of entry.added)
			if (at <= asked || fresh.some((m) => m.name === name))
				entry.added.delete(name);
		for (const m of fresh) owners.set(m.name, box);
		if (!same) {
			try {
				offline?.save(box, fresh);
			} catch {
				// the stored copy is a convenience: the list itself does not fail with it
			}
		}
		// an answer that came after the list had gone on without it: the lists are asked again
		if (wasFailing) emit({ type: "resync" });
	}

	/** A box that did not give its list, whatever the reason: the reason is logged once until it answers again. */
	function failed(entry: Attached, why: string): void {
		entry.fresh = false;
		if (entry.failing !== null) return;
		entry.failing = why;
		log(
			`${entry.link.name} did not give its machines, so the last list stays: ${why}`,
		);
	}

	function ask(box: BoxId, entry: Attached): Promise<void> {
		if (!entry.listing) {
			const asked = seq;
			const changes = entry.changes;
			entry.askedAt = Date.now();
			const run = entry.driver.list().then(
				(fresh) => {
					if (changes === entry.changes) answered(box, entry, fresh, asked);
				},
				(error: unknown) =>
					failed(
						entry,
						error instanceof NeoError
							? `${error.code}: ${error.message.slice(0, 200)}`
							: "the box answered in a way that could not be read",
					),
			);
			const tracked: Promise<void> = run.finally(() => {
				if (entry.listing === tracked) entry.listing = null;
			});
			entry.listing = tracked;
		}
		return entry.listing;
	}

	/** One box's part of a list: never throws and never waits longer than the limit; a box that does not answer keeps its last list. */
	async function listBox(box: BoxId, entry: Attached): Promise<Machine[]> {
		// a box that already failed and has not answered yet is not waited for again: the last list stands in at once
		if (entry.failing === null || entry.listing === null) {
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), listTimeoutMs);
				timer.unref?.();
			});
			const result = await Promise.race([ask(box, entry), timeout]);
			clearTimeout(timer);
			// A box that has answered before and is only slow is not called away at the first miss: its request stays out, and the box
			// is away only when that request has been silent for twice the limit. A late answer then leaves the box as it was (no flap).
			if (
				result === "timeout" &&
				!(entry.known && Date.now() - entry.askedAt < 2 * listTimeoutMs)
			)
				failed(
					entry,
					`no answer within ${Math.round((2 * listTimeoutMs) / 1000)} seconds`,
				);
		}
		if (entry.failing === null) return entry.last.map((m) => ({ ...m, box }));
		for (const m of entry.last) owners.set(m.name, box);
		return entry.last.map((m) => ({ ...m, box, offline: true }));
	}

	async function list(): Promise<Machine[]> {
		const mine = (await local.list()).map(tagLocal);
		if (attached.size === 0) return mine;
		for (const m of mine) owners.set(m.name, "local");
		const others = await Promise.all(
			[...attached].map(([box, entry]) => listBox(box, entry)),
		);
		return [...mine, ...others.flat()];
	}

	const labelOf = (box: BoxId): string =>
		box === "local" ? "box 1" : (attached.get(box)?.link.name ?? "a box");

	/**
	 * The machines of the other boxes that are the machine `name` of `box` (the same UUID) or carry its name. A box that does not answer
	 * counts by its last list; nothing is read as "not there" on an error of `box` itself (the call that follows meets that error).
	 */
	async function twinsOf(
		box: BoxId,
		name: string,
	): Promise<{ box: BoxId; machine: Machine }[]> {
		if (attached.size === 0) return [];
		const own = await driverOf(box)
			.get(name)
			.catch(() => null);
		const found: { box: BoxId; machine: Machine }[] = [];
		const boxes: BoxId[] = ["local", ...attached.keys()];
		for (const other of boxes) {
			if (other === box) continue;
			const listed =
				other === "local"
					? await local.list().catch(() => [] as Machine[])
					: await listBox(other, attached.get(other) as Attached);
			for (const m of listed)
				if (m.name === name || (own !== null && m.id === own.id))
					found.push({ box: other, machine: m });
		}
		return found;
	}

	/** CONFLICT, in the owner's words, when the machine `name` of `box` is also defined on another box (see the top of this file). */
	async function assertNoTwin(
		box: BoxId,
		name: string,
		what: "start" | "delete",
	): Promise<void> {
		const twins = await twinsOf(box, name);
		if (twins.length === 0) return;
		const own = await driverOf(box)
			.get(name)
			.catch(() => null);
		const same = twins.filter((t) => own !== null && t.machine.id === own.id);
		const running = [
			...(own && own.state !== "stopped" ? [labelOf(box)] : []),
			...same
				.filter((t) => t.machine.state !== "stopped")
				.map((t) => labelOf(t.box)),
		];
		const where = [labelOf(box), ...twins.map((t) => labelOf(t.box))].join(
			" and ",
		);
		const runs =
			running.length > 0 ? `${name} runs on ${running.join(" and ")}. ` : "";
		if (same.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${runs}${name} is defined on ${where}: the same machine (UUID ${own?.id}). neod ${what === "start" ? "starts neither" : "deletes neither by its name"} while both are defined. On Home, settle it and choose the one to keep`,
			);
		throw new NeoError(
			"CONFLICT",
			`A different machine named ${name} is defined on ${twins.map((t) => labelOf(t.box)).join(" and ")} (UUID ${twins[0]?.machine.id}). neod does not ${what} a machine by a name that two boxes use`,
		);
	}

	/** What a call to `target` is: the box's own driver, but a new machine is checked against the names of the other boxes. */
	function scoped(box: BoxId): VmDriver {
		const target = driverOf(box);
		return {
			...target,
			async power(name, action) {
				if (action === "start") await assertNoTwin(box, name, "start");
				await target.power(name, action);
			},
			async define(spec) {
				await assertNameFree(spec.name, box);
				await target.define(spec);
				owners.set(spec.name, box);
				noted(box, spec.name, true);
			},
			async defineXml(xml, mode) {
				const name = nameOfXml(xml);
				if (name !== null && mode === "create") await assertNameFree(name, box);
				const made = await target.defineXml(xml, mode);
				owners.set(made.name, box);
				noted(box, made.name, true);
				return made;
			},
			async deleteMachine(name, opts) {
				await target.deleteMachine(name, opts).catch(goneFrom(box, name));
				gone(box, name);
			},
			async retire(name) {
				const result = await target.retire(name).catch(goneFrom(box, name));
				gone(box, name);
				return result;
			},
		};
	}

	const driver: CompositeVm = {
		capabilities: () => local.capabilities(),
		list,
		get: (name) => byName(name, (d) => d.get(name)),
		async power(name, action) {
			if (action === "start" && attached.size > 0)
				await assertNoTwin((await resolve(name)) ?? "local", name, "start");
			await byName(name, (d) => d.power(name, action));
		},
		onDiscLook: (hooks) => local.onDiscLook?.(hooks),
		watch(listener) {
			listeners.add(listener);
			subscriptions.set(listener, new Map());
			subscribe(listener, "local", local);
			for (const [box, entry] of attached)
				subscribe(listener, box, entry.driver);
			return () => {
				listeners.delete(listener);
				for (const off of subscriptions.get(listener)?.values() ?? []) off();
				subscriptions.delete(listener);
			};
		},
		async define(spec) {
			const box = spec.box ?? "local";
			if (attached.size === 0 && box === "local")
				return await local.define(spec);
			await scoped(box).define(spec);
		},
		async deleteMachine(name, opts) {
			if (attached.size > 0)
				await assertNoTwin((await resolve(name)) ?? "local", name, "delete");
			await byName(name, (d) => d.deleteMachine(name, opts));
			owners.delete(name);
		},
		dumpXml: (name) => byName(name, (d) => d.dumpXml(name)),
		async defineXml(xml, mode) {
			if (attached.size === 0) return await local.defineXml(xml, mode);
			const name = nameOfXml(xml);
			// "replace" is a machine that exists: its own box; "create" has no box to say, so it is box 1's
			const box =
				mode === "replace" && name !== null
					? ((await resolve(name)) ?? "local")
					: "local";
			return await scoped(box).defineXml(xml, mode);
		},
		materializeNvram: (name) => byName(name, (d) => d.materializeNvram(name)),
		returnFreedMemory: (name) => byName(name, (d) => d.returnFreedMemory(name)),
		setTitle: (name, title) => byName(name, (d) => d.setTitle(name, title)),
		async retire(name) {
			const result = await byName(name, (d) => d.retire(name));
			owners.delete(name);
			return result;
		},
		pools: (opts) => local.pools(opts),
		setNasPools: (dirs) => local.setNasPools(dirs),
		// data disks are on this server only, and so are the machines asked about here
		setDiskPool: (pool, on) => local.setDiskPool(pool, on),
		diskFacts: (name, target) => local.diskFacts(name, target),
		volumes: (pool, opts) => local.volumes(pool, opts),
		createVolume: (pool, name, capacity, format, opts) =>
			local.createVolume(pool, name, capacity, format, opts),
		deleteVolume: (pool, name) => local.deleteVolume(pool, name),
		volumeHolders: (pool, volume) => local.volumeHolders(pool, volume),
		firmwareHolders: (who) => local.firmwareHolders(who),
		flushPool: (pool, opts) => local.flushPool(pool, opts),
		resizeVolume: (pool, name, capacity, format) =>
			local.resizeVolume(pool, name, capacity, format),
		cloneVolume: (pool, from, to, format) =>
			local.cloneVolume(pool, from, to, format),
		convertVolume: (from, to) => local.convertVolume(from, to),
		uploadVolume: (pool, name, file) => local.uploadVolume(pool, name, file),
		downloadVolume: (pool, name, file) =>
			local.downloadVolume(pool, name, file),
		readVolume: (pool, name, opts) => local.readVolume(pool, name, opts),
		writeVolume: (pool, name, bytes, source, opts) =>
			local.writeVolume(pool, name, bytes, source, opts),
		...(local.describeImage
			? {
					describeImage: (file: string, format: "qcow2" | "raw") =>
						local.describeImage?.(file, format) as Promise<string>,
				}
			: {}),
		backupDisk: (name, target, opts) =>
			byName(name, (d) => d.backupDisk(name, target, opts)),
		updateHardware: (name, patch) =>
			byName(name, (d) => d.updateHardware(name, patch)),
		expandDisk: (name, target, bytes) =>
			byName(name, (d) => d.expandDisk(name, target, bytes)),
		addDisk: (name, size, bus, opts) =>
			byName(name, (d) => d.addDisk(name, size, bus, opts)),
		setCdrom: (name, target, image) =>
			byName(name, (d) => d.setCdrom(name, target, image)),
		safetySupport: (name) => byName(name, (d) => d.safetySupport(name)),
		safetySnapshot: (name, id, opts) =>
			byName(name, (d) => d.safetySnapshot(name, id, opts)),
		revertSafetySnapshot: (name, id, xml) =>
			byName(name, (d) => d.revertSafetySnapshot(name, id, xml)),
		releaseSafetySnapshot: (name, id) =>
			byName(name, (d) => d.releaseSafetySnapshot(name, id)),
		backupSnapshotSupport: (name, targets) =>
			byName(name, (d) => d.backupSnapshotSupport(name, targets)),
		beginBackupSnapshot: (name, id, targets) =>
			byName(name, (d) => d.beginBackupSnapshot(name, id, targets)),
		// by name alone these are box 1's: merging by the name would ask the other box where both define the machine, which
		// answers "nothing", and box 1's layer would stay
		endBackupSnapshot: (name, id, targets) =>
			local.endBackupSnapshot(name, id, targets),
		backupOverlayBytes: (name, id) =>
			byName(name, (d) => d.backupOverlayBytes(name, id)),
		// this server's layers; those of a box are asked of its own driver (`on(box)`, its `layers`)
		backupOverlays: () => local.backupOverlays(),
		removeBackupLayer: (volume, opts) => local.removeBackupLayer(volume, opts),
		snapshots: (name) => byName(name, (d) => d.snapshots(name)),
		createSnapshot: (name, input, opts) =>
			byName(name, (d) => d.createSnapshot(name, input, opts)),
		revertSnapshot: (name, snapshot) =>
			byName(name, (d) => d.revertSnapshot(name, snapshot)),
		deleteSnapshot: (name, snapshot) =>
			byName(name, (d) => d.deleteSnapshot(name, snapshot)),
		async stats() {
			const mine = await local.stats();
			if (attached.size === 0) return mine;
			const all: DomainStats[] = [...mine];
			await Promise.all(
				[...attached.values()].map(async (entry) => {
					try {
						all.push(...(await entry.driver.stats()));
					} catch {
						// a box that is away has no numbers
					}
				}),
			);
			return all;
		},
		addresses: (name) => byName(name, (d) => d.addresses(name)),
		agentInfo: (name) => byName(name, (d) => d.agentInfo(name)),
		consoleSocket: (name) => byName(name, (d) => d.consoleSocket(name)),
		screenshot: (name, file, opts) =>
			byName(name, (d) => d.screenshot(name, file, opts)),
		input: (name, events, opts) =>
			byName(name, (d) => d.input(name, events, opts)),
		screenSize: (name) => byName(name, (d) => d.screenSize(name)),
		guestExec: (name, req, opts) =>
			byName(name, (d) => d.guestExec(name, req, opts)),
		guestFileRead: (name, path, max, opts) =>
			byName(name, (d) => d.guestFileRead(name, path, max, opts)),
		guestFileWrite: (name, path, data, mode, opts) =>
			byName(name, (d) => d.guestFileWrite(name, path, data, mode, opts)),
		convertImage: (src, dst, format, onProgress, opts) =>
			local.convertImage(src, dst, format, onProgress, opts),

		on(box) {
			return scoped(box);
		},
		assertNameFree,
		async boxOf(machine) {
			const box = attached.size === 0 ? null : await resolve(machine);
			if (box) return box;
			if (await local.get(machine)) return "local";
			throw new NeoError("NOT_FOUND", `No machine named ${machine}`);
		},

		attach(box, driver, link, helper) {
			if (box === "local") throw new NeoError("INVALID", "That is box 1");
			attached.get(box)?.offLink();
			const stored = offline?.load(box);
			const entry: Attached = {
				driver,
				link,
				helper: helper ?? null,
				offLink: link.onChange(() => emit({ type: "resync" })),
				last: stored ?? [],
				fresh: false,
				known: offline?.has ? offline.has(box) : (stored?.length ?? 0) > 0,
				added: new Map(),
				failing: null,
				listing: null,
				askedAt: 0,
				changes: 0,
			};
			attached.set(box, entry);
			for (const m of entry.last) owners.set(m.name, box);
			for (const listener of listeners) subscribe(listener, box, driver);
			emit({ type: "resync" });
			return () => driverGone(box);
		},
		detach(box) {
			driverGone(box);
			offline?.forget(box);
		},
		boxes: () => [...attached.keys()],
		nameOf: (box) => attached.get(box)?.link.name,
		away: (box) => attached.get(box)?.link.online?.() === false,
		known: (box) => attached.get(box)?.last ?? [],
		forgetKnown(box, machine) {
			// The caller checks that the box is offline (the connection's word); a list that the box gives later is the truth again.
			const entry = attached.get(box);
			if (!entry) return () => {};
			const is = (m: Machine) =>
				m.name === machine.name || m.id === machine.uuid;
			const before = entry.last;
			const gone = before.filter(is);
			const added = entry.added.get(machine.name);
			const owner = owners.get(machine.name);
			entry.last = before.filter((m) => !is(m));
			const after = entry.last;
			entry.added.delete(machine.name);
			if (owner === box) owners.delete(machine.name);
			offline?.save(box, entry.last);
			return () => {
				// a list that came meanwhile is the truth and is kept as it is
				if (attached.get(box) !== entry || entry.last !== after) return;
				entry.last = [...after, ...gone];
				if (added !== undefined) entry.added.set(machine.name, added);
				if (owner === box && !owners.has(machine.name))
					owners.set(machine.name, box);
				offline?.save(box, entry.last);
			};
		},
		helperOf(box) {
			const helper = attached.get(box)?.helper;
			if (!helper) throw new NeoError("NOT_FOUND", "There is no such box");
			return helper;
		},
		setOfflineStore(store) {
			offline = store;
		},
		setLog(next) {
			log = next;
		},
	};

	function driverGone(box: BoxId): void {
		const entry = attached.get(box);
		if (!entry) return;
		entry.offLink();
		attached.delete(box);
		for (const [name, owner] of [...owners])
			if (owner === box) owners.delete(name);
		for (const subs of subscriptions.values()) {
			subs.get(box)?.();
			subs.delete(box);
		}
		emit({ type: "resync" });
	}

	return driver;
}

/** The link of a box connection as the composite wants it: the lists are asked again when the box comes or goes. */
export function connectionLink(
	connection: Pick<BoxConnection, "onState" | "state">,
	name: string,
): BoxLinkInfo {
	return {
		name,
		online: () => connection.state.link === "online",
		onChange(callback) {
			let was = connection.state.link === "online" ? "online" : "away";
			return connection.onState((state) => {
				const now = state.link === "online" ? "online" : "away";
				if (was !== now) callback();
				was = now;
			});
		},
	};
}

/** Whether `vm` is the composite driver (a host that was not made by `createHost`, a test's own mock, is not). */
export function isCompositeVm(vm: VmDriver): vm is CompositeVm {
	const candidate = vm as Partial<CompositeVm>;
	return (
		typeof candidate.on === "function" && typeof candidate.attach === "function"
	);
}

/**
 * The driver of one box, for a caller that follows a machine's disks (backup, restore, export, disk owners, the ISO library): the
 * pool and volume calls say which box. A driver that is not the composite has only box 1.
 */
export function vmOn(vm: VmDriver, box: BoxId = "local"): VmDriver {
	if (typeof (vm as Partial<BoxedVmDriver>).on === "function")
		return (vm as BoxedVmDriver).on(box);
	if (box === "local") return vm;
	throw new NeoError("NOT_FOUND", "There is no such box");
}

/** Checks a new machine's name against the other boxes (nothing to check for a driver that has only box 1). */
export async function assertNameFreeOn(
	vm: VmDriver,
	name: string,
	box: BoxId = "local",
): Promise<void> {
	if (typeof (vm as Partial<BoxedVmDriver>).assertNameFree === "function")
		await (vm as BoxedVmDriver).assertNameFree(name, box);
}

/** The box a machine lives on: "local" for a driver that has only box 1; NOT_FOUND when no box has it. */
export async function boxOfMachine(vm: VmDriver, name: string): Promise<BoxId> {
	if (typeof (vm as Partial<BoxedVmDriver>).boxOf === "function")
		return await (vm as BoxedVmDriver).boxOf(name);
	return "local";
}

/** The neo-helper of a box: box 1's own for "local", the box's through its agent otherwise. */
export function helperOn(
	vm: VmDriver,
	local: HelperClient,
	box: BoxId = "local",
): HelperClient {
	if (box === "local") return local;
	if (isCompositeVm(vm)) return vm.helperOf(box);
	throw new NeoError("NOT_FOUND", "There is no such box");
}
