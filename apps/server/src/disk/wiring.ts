import type { HostDrivers } from "@neo/host";
import { mountPointOf } from "@neo/shared";
import type { DiskParts } from "../context.js";
import type { Db } from "../db/open.js";
import { createDiskScanJob } from "../jobs/kinds/disk-scan.js";
import type { JobImpl, JobService } from "../jobs/service.js";
import { OriginalStore } from "../machines/originals.js";
import type { StorageService } from "../storage/service.js";
import { DiskAttention } from "./attention.js";
import { createDataDisks } from "./data-disks/wiring.js";
import { DiskOwners, type OwnerDeps } from "./owners.js";
import { DiskService } from "./service.js";
import { DiskStore } from "./store.js";

// The Disk app's parts, put together in one place (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): the stored scans, the
// `disk.scan` job (registered with its dependencies, replacing the placeholder of `JOB_KINDS`), the nightly schedule, the owner
// lookup and Home's items. `app.ts` calls this once; `start`/`stop` go to its `onReady`/`onClose`.

export interface DiskWiringDeps {
	db: Db;
	host: HostDrivers;
	jobs: Pick<
		JobService,
		"register" | "start" | "list" | "cancel" | "activeParams"
	>;
	storage?: Pick<StorageService, "list">;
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

export function createDisk(deps: DiskWiringDeps): DiskWiring {
	const store = deps.override?.store ?? new DiskStore(deps.db, deps.clock);
	const service =
		deps.override?.service ??
		new DiskService({
			store,
			jobs: deps.jobs,
			host: deps.host,
			storage: deps.storage,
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
	const owners =
		deps.override?.owners ??
		new DiskOwners(
			{
				docker: deps.features.docker ? deps.host.docker : undefined,
				dockerRoot: deps.roots.dockerRoot,
				dockerStores: deps.dockerStores,
				stacks: deps.stacks,
				stacksRoot: deps.roots.stacks,
				vm: deps.features.machines ? deps.host.vm : undefined,
				// the disks of the originals of machines that were moved away are held by no definition: their owner is the machine that left
				originals: () =>
					deps.features.machines
						? originals
								.list()
								.filter((r) => r.fromBox === "local")
								.map((r) => ({ name: r.name, volumes: r.volumes }))
						: [],
				neo: {
					dataDir: deps.roots.dataDir,
					backupCache: deps.roots.backupCache,
					notesDir: deps.roots.notesDir,
					nasMounts,
				},
				onError: (what) =>
					deps.onError(`the owners of the folders (${what})`, null),
			},
			deps.clock,
		);
	const attention =
		deps.override?.attention ??
		new DiskAttention({
			filesystems: () => service.filesystems(),
			store,
			onError: deps.onError,
		});
	deps.jobs.register(
		createDiskScanJob(() => ({
			helper: deps.host.helper,
			store,
			nasMounts,
			usedBytes: async (root) =>
				(await service.filesystems()).find(
					(f) => f.kind === "local" && f.mount === root,
				)?.usedBytes ?? null,
			afterScan: () => attention.refresh(),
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
	return {
		parts: { service, store, owners, attention, data },
		start() {
			service.recover();
			service.start();
			attention.start();
			data.start();
		},
		stop() {
			service.stop();
			attention.stop();
			data.stopLooking();
		},
	};
}
