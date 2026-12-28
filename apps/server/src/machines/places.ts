import { type HelperClient, type VmDriver, vmOn } from "@neo/host";
import {
	type DataDiskList,
	type DataSlot,
	isVmDiskPool,
	MachinePlace,
	type MachinePlaceView,
	NeoError,
	placeOfPool,
	poolOfPlace,
	slotOfPool,
	type VmPoolName,
} from "@neo/shared";
import type { DataDisks, DiskUse } from "../disk/data-disks/service.js";
import type { JobService } from "../jobs/service.js";

// The places the disks of machines can lie in on this server: the system disk and each data disk. A data disk that comes and goes
// takes its storage pool with it. libvirt never starts such a pool by itself, so nothing is made in the empty folder of a disk that
// is away; a machine whose disk is there again starts like any other.

/** How often the pools are brought in step with the disks. */
const FOLLOW_MS = 30_000;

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
	const values = (params: unknown): unknown[] =>
		Object.values(
			(params as { diskPool?: Record<string, unknown> } | null)?.diskPool ?? {},
		);
	return [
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
}

/** Work of neod that writes on a data disk without a machine running there: the machine's name, and the pools it touches. */
export interface DiskWork {
	name: string;
	pools: VmPoolName[];
}

export interface MachinePlacesDeps {
	driver: VmDriver;
	helper: Pick<HelperClient, "call">;
	/** The data disks; they are put together after the machines. */
	disks: () =>
		| (Pick<DataDisks, "ensureMounted" | "seenNow"> & {
				list(): Promise<Pick<DataDiskList, "disks">>;
		  })
		| undefined;
	/** The jobs that work on disk files now. */
	work: () => DiskWork[];
	onError: (error: unknown) => void;
}

export class MachinePlaces implements DiskUse {
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly deps: MachinePlacesDeps) {}

	private get vm(): VmDriver {
		return vmOn(this.deps.driver, "local");
	}

	start(): void {
		const follow = () =>
			void this.follow().catch((error) => this.deps.onError(error));
		this.timer ??= setInterval(follow, FOLLOW_MS);
		this.timer.unref?.();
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
		const pool = poolOfPlace(place);
		if (place === "system") return pool;
		const disks = this.deps.disks();
		if (!disks)
			throw new NeoError("UNAVAILABLE", "The data disks are not looked at yet");
		await disks.ensureMounted(place);
		await this.deps.helper.call("datadisk.folder", {
			slot: place,
			folder: "machines",
		});
		await this.vm.setDiskPool(pool as Exclude<VmPoolName, "neo-vms">, true);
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
			await this.vm
				.setDiskPool(name as Exclude<VmPoolName, "neo-vms">, on)
				.catch((error) => this.deps.onError(error));
		}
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
		const names = new Set(
			this.deps
				.work()
				.filter((w) => w.pools.includes(pool))
				.map((w) => w.name),
		);
		try {
			for (const machine of await this.vm.list()) {
				if (machine.state === "stopped") continue;
				const detail = await this.vm.get(machine.name);
				if (detail?.disks.some((d) => d.pool === pool)) names.add(machine.name);
			}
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
