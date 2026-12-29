import type { DockerDriver, HelperClient } from "@neo/host";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ensureICloudImage } from "../../backups/icloud/image.js";
import { diskSpace, type SpaceDeps } from "../../backups/space.js";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import type { DataDisks } from "../../disk/data-disks/service.js";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import { createStackDataMoveJob } from "../../jobs/kinds/stack-data-move.js";
import type { JobImpl, JobService } from "../../jobs/service.js";
import { readStorageSettings } from "../../machines/storage-settings.js";
import type { StackService } from "../service.js";
import { DataCopier } from "./copier.js";
import { DataMoves, type MovedVolume } from "./move.js";
import { StackData } from "./service.js";

/** The image that copies apps' data, by the id neod built (or the installer did): the tag alone is not trusted. */
const IMAGE_KEY = "stacks.data_image";
const Trusted = z.object({
	tag: z.string().max(200),
	id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

export function createStackData(o: {
	db: Db;
	clock: () => number;
	docker: DockerDriver;
	helper: Pick<HelperClient, "call">;
	stacks: StackService;
	jobs: JobService;
	disks: () => DataDisks | undefined;
	sizes: () => Promise<Record<string, number>>;
	/** The mock host has no such image. */
	mockImage?: string;
	statfs?: SpaceDeps["statfs"];
	dockerRoot?: string;
	watchMs?: number;
	mountinfo?: () => Promise<string>;
	moved?: (stackId: string, items: MovedVolume[]) => void;
	say: (stack: string, message: string) => void;
	onError: (what: string, error: unknown) => void;
}): StackData {
	const { db, clock, docker, stacks, jobs } = o;
	const dockerRoot = o.dockerRoot ?? "/var/lib/docker";
	const trust = {
		get: () => {
			const row = db
				.select()
				.from(setting)
				.where(eq(setting.key, IMAGE_KEY))
				.get();
			const parsed = Trusted.safeParse(row?.value);
			return parsed.success ? parsed.data : null;
		},
		set: (value: { tag: string; id: string }) => {
			const updatedAt = clock();
			db.insert(setting)
				.values({ key: IMAGE_KEY, value, updatedAt })
				.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
				.run();
		},
	};
	const moves = new DataMoves({
		db,
		clock,
		stacks,
		docker,
		helper: o.helper,
		jobs,
		copier: new DataCopier({
			docker,
			image: async (opts) =>
				o.mockImage ?? (await ensureICloudImage(docker, trust, opts)),
		}),
		disks: o.disks,
		space: {
			...(o.statfs ? { statfs: o.statfs } : {}),
			reservePercent: () => readStorageSettings(db).reservePercent,
		},
		dockerRoot,
		...(o.moved ? { moved: o.moved } : {}),
		waits: (row) => stacks.waitsForStorage(row),
		...(o.mountinfo ? { mountinfo: o.mountinfo } : {}),
		say: o.say,
		onError: o.onError,
		...(o.watchMs === undefined ? {} : { watchMs: o.watchMs }),
	});
	const data = new StackData({
		moves,
		sizes: o.sizes,
		system: async () => {
			const space = await (o.statfs ?? diskSpace)(dockerRoot);
			return {
				totalBytes: space.capacityBytes,
				freeBytes: space.availableBytes,
			};
		},
	});
	jobs.register(createStackDataMoveJob(() => moves) as JobImpl<unknown>);
	jobs.register(createStackDataDeleteJob(() => data) as JobImpl<unknown>);
	stacks.openMoves = () => moves.open();
	stacks.folderHolds = (row) => data.folderHolds(row);
	stacks.otherDisk = (row) => data.otherDisk(row);
	stacks.dataOfDeleted = (row, asked) => data.appDeleted(row, asked);
	stacks.dataPlaces = {
		check: (place) => data.check(place),
		set: (stackId, place) => data.store.setPlace(stackId, place),
		of: (stackId) => data.store.place(stackId),
	};
	return data;
}
