import { type HelperClient, type VmDriver, vmOn } from "@neo/host";
import {
	type DataDiskList,
	type DataSlot,
	dataDiskPath,
	isVmDiskPool,
	type MachineDetail,
	MachinePlace,
	type MachinePlaceView,
	NeoError,
	placeOfPool,
	poolOfPlace,
	slotOfPool,
	type VmPoolName,
} from "@neo/shared";
import type { DataDisks, DiskUser } from "../disk/data-disks/service.js";
import type { JobService } from "../jobs/service.js";
import { DiskReturn, type OnDataDisk } from "./disk-return.js";

// The places the disks of machines can lie in on this server: the system disk and each data disk. A data disk that comes and goes
// takes its storage pool with it. libvirt never starts such a pool by itself, so nothing is made in the empty folder of a disk that
// is away; a machine whose disk is there again starts like any other.

/** How often the pools are brought in step with the disks. */
const FOLLOW_MS = 30_000;
/** How long the start of neod waits for the first time, so that what settles cut off work finds the pools running. */
const FIRST_MS = 5_000;

export const SYSTEM_PLACE = "System disk";
/** What a disk is told to be in use by when libvirt cannot say which machines run. */
export const UNSEEN_MACHINES = "machines neod cannot see now";

/** What the owner calls a place. */
export const placeNameOf = (
	place: MachinePlace,
	disks: Pick<DataDisks, "seenNow"> | undefined,
): string =>
	place === "system"
		? SYSTEM_PLACE
		: (disks?.seenNow().find((d) => d.slot === place)?.name ??
			`Disk ${place.slice(4)}`);

/** The data disks as places to choose from. */
export const diskPlaces = (
	list: Pick<DataDiskList, "disks"> | undefined,
): MachinePlaceView[] =>
	(list?.disks ?? [])
		.filter((d) => d.state !== "preparing" && d.state !== "not-finished")
		.map((d) => ({
			place: d.slot,
			name: d.name,
			ready: d.state === "ready",
			totalBytes: d.totalBytes,
			freeBytes: d.freeBytes,
		}));

/** The machines' disk files the running jobs work on. The params of a job of an older neod may lack a field: it is not counted. */
export function diskWorkOf(jobs: Pick<JobService, "activeParams">): DiskWork[] {
	const text = (params: unknown, key: string): string | null => {
		const value = (params as Record<string, unknown> | null)?.[key];
		return typeof value === "string" ? value : null;
	};
	/** A job that names the machine whose disks it reads; one on another box touches no disk of this server. */
	const reads = (params: unknown, key: string, box: string): DiskWork[] => {
		const name = text(params, key);
		return name !== null && (text(params, box) ?? "local") === "local"
			? [{ name, pools: [], disksOf: name }]
			: [];
	};
	const values = (params: unknown): unknown[] =>
		Object.values(
			(params as { diskPool?: Record<string, unknown> } | null)?.diskPool ?? {},
		);
	const writes = [
		...jobs.activeParams("vm.restore").map(({ params }) => ({
			name: text(params, "name") ?? "",
			pools: values(params).map((p) =>
				typeof p === "string" ? placeOfPool(p) : null,
			),
		})),
		...jobs.activeParams("machine.create").map(({ params }) => ({
			name: text(params, "name") ?? "",
			pools: [text(params, "place")],
		})),
		...jobs.activeParams("machine.disk-move").map(({ params }) => ({
			name: text(params, "name") ?? "",
			pools: [text(params, "to"), text(params, "from")],
		})),
	].map(({ name, pools: places }) => ({
		name,
		pools: places.flatMap((p) => {
			const place = MachinePlace.safeParse(p);
			return place.success ? [poolOfPlace(place.data)] : [];
		}),
	}));
	return [
		...writes,
		...jobs
			.activeParams("vm.backup")
			.flatMap(({ params }) => reads(params, "machine", "box")),
		...jobs
			.activeParams("disk.export")
			.flatMap(({ params }) => reads(params, "name", "box")),
		...jobs
			.activeParams("image.from-disk")
			.flatMap(({ params }) => reads(params, "machine", "machineBox")),
		...jobs
			.activeParams("machine.move")
			.flatMap(({ params }) => reads(params, "name", "from")),
		...jobs.activeParams("machine.create").flatMap(({ params }) => {
			const source = (params as { source?: { kind?: unknown } } | null)?.source;
			return source?.kind === "clone" &&
				(text(params, "box") ?? "local") === "local"
				? reads(source, "from", "box")
				: [];
		}),
	];
}

/** Work of neod on a data disk without a machine running there: the machine's name, and the pools it touches. */
export interface DiskWork {
	name: string;
	pools: VmPoolName[];
	/** The machine whose disks it reads, wherever they lie. */
	disksOf?: string;
}

export interface MachinePlacesDeps {
	driver: VmDriver;
	helper: Pick<HelperClient, "call">;
	/** The data disks; they are put together after the machines. */
	disks: () =>
		| (Pick<DataDisks, "ensureMounted" | "seenNow" | "lookAt"> & {
				list(): Promise<Pick<DataDiskList, "disks">>;
		  })
		| undefined;
	/** The jobs that work on disk files now. */
	work: () => DiskWork[];
	/** Starts a machine whose disk is back. CONFLICT and UNAVAILABLE: it cannot be tried now, and is asked for again. */
	startAgain?: (name: string) => Promise<void>;
	/** Writes a line into the log of a machine. */
	say?: (name: string, level: "info" | "warn", text: string) => void;
	clock?: () => number;
	onError: (error: unknown) => void;
}

const slotsOf = (machine: Pick<MachineDetail, "disks">): Set<DataSlot> =>
	new Set(
		machine.disks.flatMap((d) => {
			const slot = slotOfPool(d.pool);
			return slot ? [slot] : [];
		}),
	);

/** Also a file the owner put somewhere else on the disk by hand. */
const liesOn = (
	machine: Pick<MachineDetail, "disks"> | null,
	slot: DataSlot,
): boolean =>
	machine?.disks.some(
		(d) =>
			d.pool === poolOfPlace(slot) ||
			d.path?.startsWith(`${dataDiskPath(slot)}/`),
	) === true;

export class MachinePlaces implements DiskUser {
	readonly kind = "machine" as const;
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly back = new DiskReturn();
	/** One place is made ready at a time: two at once would ask the helper and libvirt for the same. */
	private readonly making = new Map<MachinePlace, Promise<VmPoolName>>();

	constructor(private readonly deps: MachinePlacesDeps) {}

	private get vm(): VmDriver {
		return vmOn(this.deps.driver, "local");
	}

	/** Resolves when the pools are in step for the first time, or after a few seconds: neod starts all the same. */
	async start(): Promise<void> {
		const follow = () =>
			this.follow().catch((error) => this.deps.onError(error));
		this.timer ??= setInterval(() => void follow(), FOLLOW_MS);
		this.timer.unref?.();
		let wait: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<void>((resolve) => {
			wait = setTimeout(resolve, FIRST_MS);
		});
		// nobody has looked at the disks yet: without a look all of them would count as away
		const first = Promise.resolve(this.deps.disks()?.list())
			.then(follow)
			.catch((error) => this.deps.onError(error));
		await Promise.race([first, late]);
		clearTimeout(wait);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** What the owner calls a place. */
	nameOf(place: MachinePlace): string {
		return placeNameOf(place, this.deps.disks());
	}

	/**
	 * The pool of a place, there and running. A data disk has to be connected and take writes (UNAVAILABLE with its name when not);
	 * its folder for machines is made when it has none.
	 */
	async ready(place: MachinePlace): Promise<VmPoolName> {
		if (place === "system") return poolOfPlace(place);
		const under = this.making.get(place);
		if (under) return under;
		const made = this.make(place).finally(() => this.making.delete(place));
		this.making.set(place, made);
		return made;
	}

	private async make(place: DataSlot): Promise<VmPoolName> {
		const pool = poolOfPlace(place) as Exclude<VmPoolName, "neo-vms">;
		const disks = this.deps.disks();
		if (!disks)
			throw new NeoError("UNAVAILABLE", "The data disks are not looked at yet");
		await disks.ensureMounted(place);
		// a pool that runs and can be read has its folder: the helper is not asked, which can be long at work on this disk
		const there = await this.vm
			.volumes(pool, { refresh: true })
			.catch(() => null);
		if (there) {
			// refused when somebody else made a pool of this name for another folder
			await this.vm.setDiskPool(pool, true);
			return pool;
		}
		await this.deps.helper.call("datadisk.folder", {
			slot: place,
			folder: "machines",
		});
		await this.vm.setDiskPool(pool, true);
		return pool;
	}

	/** Makes the data disks ready that these disks lie on; a machine does not start without them. */
	async readyFor(disks: { pool: string | null }[]): Promise<void> {
		const slots = new Set(
			disks.flatMap((d) => {
				const slot = slotOfPool(d.pool);
				return slot ? [slot] : [];
			}),
		);
		for (const slot of slots) await this.ready(slot);
	}

	/** Starts the pools of the disks that are ready and stops the ones of the disks that are not. A disk without a pool gets none. */
	async follow(): Promise<void> {
		const disks = this.deps.disks();
		if (!disks) return;
		const now = disks.seenNow();
		for (const { name, active } of await this.vm.pools()) {
			const slot = slotOfPool(name);
			if (!slot) continue;
			const on = now.some((d) => d.slot === slot && d.state === "ready");
			if (on === active) continue;
			// what was seen last can be older than the disk's set up or its return: a pool that something may just be copied into is
			// stopped only for a disk that is not ready now. Without an answer it stays until the next round.
			if (!on) {
				const state = await disks.lookAt(slot).then(
					(d) => d?.state ?? null,
					() => "ready",
				);
				if (state === "ready") continue;
			}
			await this.vm
				.setDiskPool(name as Exclude<VmPoolName, "neo-vms">, on)
				.catch((error) => this.deps.onError(error));
		}
		if (now.length > 0) await this.startReturned(now);
	}

	/** Starts the machines that are off only because their disk was not there (`disk-return.ts` has the rule). */
	private async startReturned(
		now: { slot: DataSlot; state: string }[],
	): Promise<void> {
		const { startAgain } = this.deps;
		if (!startAgain) return;
		const found: OnDataDisk[] = [];
		for (const machine of await this.vm.list()) {
			if (!machine.autostart) continue;
			const detail = await this.vm.get(machine.name);
			const slots = detail ? slotsOf(detail) : new Set<DataSlot>();
			if (slots.size === 0) continue;
			const ready = [...slots].every((slot) =>
				now.some((d) => d.slot === slot && d.state === "ready"),
			);
			found.push({ ...machine, ready });
		}
		const at = (this.deps.clock ?? Date.now)();
		const say = this.deps.say ?? (() => {});
		for (const { id, name } of this.back.look(found, at)) {
			try {
				await startAgain(name);
				say(name, "info", "Its data disk is back, so neod started it");
			} catch (error) {
				const why = error instanceof Error ? error.message : "?";
				// neod works on it or is updated, or the disk went away again: not tried, so it is asked for later
				if (
					error instanceof NeoError &&
					(error.code === "CONFLICT" || error.code === "UNAVAILABLE")
				) {
					if (this.back.refused(id, why, at))
						say(
							name,
							"warn",
							`Its data disk is back, but neod cannot start it yet: ${why}`,
						);
					continue;
				}
				say(
					name,
					"warn",
					`Its data disk is back, but it did not start: ${why}`,
				);
				this.deps.onError(error);
			}
			this.back.started(id);
		}
	}

	/** A restore leaves this machine off: it is not started when its disk is back. */
	leaveOff(id: string): void {
		this.back.leaveOff(id);
	}

	/** Every place, with its room; the system disk first. */
	async list(): Promise<MachinePlaceView[]> {
		const [pools, disks] = await Promise.all([
			this.vm.pools(),
			this.deps.disks()?.list(),
		]);
		const system = pools.find((p) => p.name === "neo-vms");
		return [
			{
				place: "system",
				name: SYSTEM_PLACE,
				ready: system?.active === true,
				totalBytes: system?.capacityBytes ?? null,
				freeBytes: system?.availableBytes ?? null,
			},
			...diskPlaces(disks),
		];
	}

	/**
	 * The machines that run with a disk on this one, and those a job writes there for. A machine that is off does not hold the
	 * disk. When libvirt does not answer the disk counts as in use: nobody knows what runs on it.
	 */
	async usedBy(slot: DataSlot): Promise<string[]> {
		const pool = poolOfPlace(slot);
		const work = this.deps.work();
		const names = new Set(
			work.filter((w) => w.pools.includes(pool)).map((w) => w.name),
		);
		const read = new Set(work.flatMap((w) => w.disksOf ?? []));
		return this.seen(
			names,
			slot,
			(m) => m.state !== "stopped" || read.has(m.name),
		);
	}

	/** Every machine with a disk on this one, also those that are off: without the disk they do not start. */
	keptOn(slot: DataSlot): Promise<string[]> {
		return this.seen(new Set(), slot, () => true);
	}

	private async seen(
		names: Set<string>,
		slot: DataSlot,
		counts: (machine: { name: string; state: string }) => boolean,
	): Promise<string[]> {
		try {
			for (const machine of await this.vm.list())
				if (counts(machine) && liesOn(await this.vm.get(machine.name), slot))
					names.add(machine.name);
		} catch {
			names.add(UNSEEN_MACHINES);
		}
		return [...names];
	}
}

/** The pools a list of disks lies in. */
export const poolsOf = (disks: { pool: string | null }[]): VmPoolName[] => [
	...new Set(disks.flatMap((d) => (isVmDiskPool(d.pool) ? [d.pool] : []))),
];

/** Refuses a place of this server for a machine of another box, which has only its own system disk. */
export function assertPlaceOnBox(
	place: MachinePlace | undefined,
	box: string,
): void {
	if (box !== "local" && place !== undefined && place !== "system")
		throw new NeoError(
			"INVALID",
			"A machine on another box cannot have its disk on a data disk of this server",
		);
}
