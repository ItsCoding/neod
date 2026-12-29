import { type HostDrivers, vmOn } from "@neo/host";
import { type BoxId, mountPointOf, NeoError } from "@neo/shared";
import type { DiskParts } from "../context.js";
import type { Db } from "../db/open.js";
import {
	createDiskScanJob,
	type DiskScanJobDeps,
} from "../jobs/kinds/disk-scan.js";
import type { JobImpl, JobService } from "../jobs/service.js";
import { OriginalStore } from "../machines/originals.js";
import type { StorageService } from "../storage/service.js";
import { DiskAttention } from "./attention.js";
import { createDataDisks } from "./data-disks/wiring.js";
import { DiskOwners, type OwnerDeps, OwnersByBox } from "./owners.js";
import { type DiskBoxes, DiskService } from "./service.js";
import { DiskStore } from "./store.js";

// The Disk app's parts, put together in one place (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): the stored scans, the
// `disk.scan` job (registered with its dependencies, replacing the placeholder of `JOB_KINDS`), the nightly schedule, the owner
// lookup and Home's items. `app.ts` calls this once; `start`/`stop` go to its `onReady`/`onClose`.

export interface DiskWiringDeps {
	db: Db;
	host: HostDrivers;
	jobs: Pick<
		JobService,
		"register" | "start" | "list" | "cancel" | "activeParams" | "activeOn"
	>;
	storage?: Pick<StorageService, "list">;
	/** The second boxes the Disk app shows. Absent: this server is the only computer. */
	boxes?: DiskBoxes;
	/** Scans one file system of a second box (`scanOnBox` over the connection this server holds). */
	scanOnBox?: DiskScanJobDeps["scanOnBox"];
	/** Which computers there are, whether the Disk app shows them or not: the scans of one that was removed go. */
	listed?: {
		list(): readonly { id: string }[];
		onChange(changed: () => void): () => void;
	};
	clock: () => number;
	roots: {
		/** `/srv/stacks` */
		stacks: string;
		/** `/var/lib/docker` */
		dockerRoot: string;
		/** `/var/lib/neo` */
		dataDir: string;
		backupCache?: string;
		notesDir?: string;
	};
	stacks?: OwnerDeps["stacks"];
	/** See `OwnerDeps`. */
	dockerStores?: OwnerDeps["dockerStores"];
	features: { docker: boolean; machines: boolean };
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Parts a test or another build supplies instead. */
	override?: Partial<DiskParts>;
	/** False: the nightly schedule does not start anything yet (the catch-up gate after neo started). */
	gate?: () => boolean;
	/** Why no data disk may be set up now (neod is being updated), or null. */
	blocked?: () => string | null;
}

export interface DiskWiring {
	parts: DiskParts;
	/** Scans a stopped neo left running are over; the schedule and Home's items start. */
	start(): void;
	stop(): void;
}

/** The Docker of one computer. */
const dockerOf = (host: HostDrivers, box: BoxId) =>
	box === "local" ? host.docker : host.dockers.on(box);

export function createDisk(deps: DiskWiringDeps): DiskWiring {
	const store = deps.override?.store ?? new DiskStore(deps.db, deps.clock);
	const service =
		deps.override?.service ??
		new DiskService({
			store,
			jobs: deps.jobs,
			host: deps.host,
			storage: deps.storage,
			boxes: deps.boxes,
			clock: deps.clock,
			log: deps.log,
			onError: deps.onError,
			...(deps.gate ? { gate: deps.gate } : {}),
		});
	const nasMounts = async (): Promise<string[]> =>
		((await deps.storage?.list()) ?? [])
			.filter((share) => !share.foreign)
			.map((share) => mountPointOf(share.spec.name));
	const originals = new OriginalStore(deps.db, deps.clock);
	const ownersOf = (box: BoxId): DiskOwners =>
		new DiskOwners(
			{
				box,
				docker: deps.features.docker ? dockerOf(deps.host, box) : undefined,
				dockerRoot: deps.roots.dockerRoot,
				// only this server can have Docker's images on a data disk
				dockerStores: box === "local" ? deps.dockerStores : undefined,
				stacks: deps.stacks,
				stacksRoot: deps.roots.stacks,
				vm: deps.features.machines ? vmOn(deps.host.vm, box) : undefined,
				// the disks of the originals of machines that were moved away are held by no definition: their owner is the machine that left
				originals: () =>
					deps.features.machines
						? originals
								.list()
								.filter((r) => r.fromBox === box)
								.map((r) => ({ name: r.name, volumes: r.volumes }))
						: [],
				// a second box is installed at the same fixed paths, and holds no backup cache, no notes and no share of this server
				neo:
					box === "local"
						? {
								dataDir: deps.roots.dataDir,
								backupCache: deps.roots.backupCache,
								notesDir: deps.roots.notesDir,
								nasMounts,
							}
						: { dataDir: deps.roots.dataDir, nasMounts: async () => [] },
				onError: (what) =>
					deps.onError(`the owners of the folders (${what})`, null),
			},
			deps.clock,
		);
	const byBox = new OwnersByBox(
		ownersOf,
		(box) => deps.boxes?.filesystems(box).state === "live",
	);
	const owners = deps.override?.owners ?? byBox;
	const attention =
		deps.override?.attention ??
		new DiskAttention({
			filesystems: () => service.filesystems("local"),
			store,
			boxes: () => deps.boxes?.list() ?? [],
			onError: deps.onError,
		});
	deps.jobs.register(
		createDiskScanJob(() => ({
			helper: deps.host.helper,
			store,
			nasMounts,
			...(deps.scanOnBox ? { scanOnBox: deps.scanOnBox } : {}),
			usedBytes: async (root, box) =>
				(await service.filesystems(box)).find(
					(f) => f.kind === "local" && f.mount === root,
				)?.usedBytes ?? null,
			afterScan: (root, box) => attention.refresh(box, root),
			began: (box) => service.walkBegan(box),
			ended: (box) => {
				service.walkEnded(box);
				// a box that was removed while it was scanned leaves nothing
				forgetRemoved();
				try {
					attention.forget(box, service.dropUnnamed(box));
				} catch (error) {
					// the box is not there any more: its scans went above
					if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
						deps.onError("removing old scans of a box", error);
				}
			},
		})) as JobImpl<unknown>,
	);
	const data =
		deps.override?.data ??
		createDataDisks({
			db: deps.db,
			helper: deps.host.helper,
			jobs: deps.jobs,
			clock: deps.clock,
			log: deps.log,
			onError: deps.onError,
			...(deps.blocked ? { blocked: deps.blocked } : {}),
		});
	/** The scans of the boxes that are not there any more, also of those removed while neod was not running. */
	const forgetRemoved = (): void => {
		if (!deps.listed) return;
		try {
			const there = new Set(deps.listed.list().map((b) => b.id));
			for (const { params } of deps.jobs.activeParams("disk.scan")) {
				const box = (params as { box?: BoxId } | null)?.box ?? "local";
				if (box === "local" || there.has(box)) continue;
				service.forgetBox(box).catch((error: unknown) => {
					deps.onError("stopping the scan of a removed box", error);
				});
			}
			for (const box of store.boxes()) {
				if (box === "local" || there.has(box)) continue;
				store.forgetBox(box);
				byBox.forget(box);
			}
		} catch (error) {
			deps.onError("removing the scans of a removed box", error);
		}
	};
	let offBoxes: (() => void) | undefined;
	return {
		parts: { service, store, owners, attention, data },
		start() {
			forgetRemoved();
			offBoxes = deps.listed?.onChange(forgetRemoved);
			service.recover();
			service.start();
			attention.start();
			data.start();
		},
		stop() {
			offBoxes?.();
			service.stop();
			attention.stop();
			data.stopLooking();
		},
	};
}
