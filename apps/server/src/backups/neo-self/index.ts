import { itemTag, NEO_ITEM_ID } from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import type { ResticPort } from "../items/restic-port.js";
import type { ItemsService } from "../items/service.js";
import { ownScheduleOf } from "../items/store.js";
import { sweepStaging } from "./backup.js";
import { cleanUpConversations } from "./conversations-stream.js";
import { createNeoSelfHooks, STAGING_MAX_AGE_MS } from "./hooks.js";
import {
	type Conversations,
	type NeoSelfPaths,
	neoSelfPathsFromEnv,
} from "./paths.js";
import { reportSelfRestore } from "./report.js";
import { startStoppedStacks } from "./stacks.js";

/**
 * How often neo looks for the result of a swap, for as long as it runs: the swap that restarted neo writes it after the restart (the
 * neo that starts finds it), and a swap that was refused or failed without stopping neo writes it for the neo that still runs.
 * One `lstat` of a file that is almost never there.
 */
const REPORT_EVERY_MS = 3000;

const ARCHIVES_EVERY_MS = 86_400_000;
const ARCHIVES_TIMEOUT_MS = 300_000;

export interface NeoSelfWiring {
	items: ItemsService;
	db: Db;
	jobs: JobService;
	/** The one restic repository (the Docker backups' service). A host without it has nothing to write a backup of neo to. */
	restic: ResticPort | undefined;
	clock: () => number;
	zone: () => string;
	/** Defaults to the paths of the environment. */
	paths?: NeoSelfPaths;
	/** See `StagingDeps.conversations`. */
	conversations?: () => Promise<Conversations | null>;
	onError?: (what: string, error: unknown) => void;
}

/**
 * Gives neo's own backup item its backup (milestone B2): attaches the hooks to the items layer's `neo` kind. Returns what runs at
 * the start of the server (the report of a restore in place that restarted neo) and the function that detaches again; undefined
 * on a host without a repository, where the item stays as B1 left it (it cannot run).
 */
export function attachNeoSelfBackup(
	w: NeoSelfWiring,
): { detach: () => void; onReady: () => Promise<void> } | undefined {
	const neo = w.items.neo;
	if (!neo || !w.restic) return undefined;
	const paths = w.paths ?? neoSelfPathsFromEnv();
	const { restic } = w;
	const going = () =>
		w.jobs
			.list({ active: true })
			.some((job) => job.kind === "neo.backup" || job.kind === "neo.restore");
	/** When there was last a look for archives without their backup. */
	let looked = Number.NEGATIVE_INFINITY;
	/** Not beside a backup, whose own archive is there before its backup is: that cleans up itself at its end. */
	const dropArchives = async () => {
		if (!restic.configured() || going()) return;
		try {
			await cleanUpConversations(
				await restic.resticSetup(),
				itemTag(NEO_ITEM_ID),
				AbortSignal.timeout(ARCHIVES_TIMEOUT_MS),
				going,
			);
			looked = w.clock();
		} catch (error) {
			w.onError?.("the archives of deleted backups of neod", error);
		}
	};
	const hooks = createNeoSelfHooks({
		db: w.db,
		clock: w.clock,
		zone: w.zone,
		jobs: w.jobs,
		restic: w.restic,
		ledger: w.items.ledger,
		paths,
		conversations: w.conversations,
		dropArchives,
		retention: () =>
			(
				ownScheduleOf(w.items.store.get(NEO_ITEM_ID) ?? { schedule: null }) ??
				w.items.defaults.get("neo")
			).retention,
	});
	const undo = neo.attach(hooks);
	let timer: NodeJS.Timeout | undefined;
	let looking = false;
	let tidying: NodeJS.Timeout | undefined;
	/** What a run left behind that was cut off (a crash, a power loss): not kept until the next backup. */
	const tidy = async () => {
		if (going()) return;
		await sweepStaging(paths.stagingRoot, w.clock(), STAGING_MAX_AGE_MS).catch(
			(error) => w.onError?.("what a backup of neod left behind", error),
		);
	};
	const look = async (): Promise<boolean> => {
		try {
			// a restore job that is still waiting for the swap's outcome reads the file itself and settles its stacks: not taken from it
			if (w.jobs.list({ active: true, kind: "neo.restore" }).length > 0)
				return false;
			const found = await reportSelfRestore({
				db: w.db,
				restoredRoot: paths.restoredRoot,
				clock: w.clock,
				...(w.onError ? { onError: w.onError } : {}),
			});
			if (found === null) return false;
			// the swap is over (restored, undone or refused): the stacks it made stop run again from the folders that are there now
			await startStoppedStacks({
				db: w.db,
				jobs: w.jobs,
				restoredRoot: paths.restoredRoot,
				...(w.onError ? { onError: w.onError } : {}),
			});
			return true;
		} catch (error) {
			w.onError?.(
				"the result of the restore of neod could not be reported",
				error,
			);
			return false;
		}
	};
	return {
		detach: () => {
			if (timer) clearInterval(timer);
			if (tidying) clearInterval(tidying);
			undo();
		},
		onReady: async () => {
			await look();
			await tidy();
			if (tidying) clearInterval(tidying);
			tidying = setInterval(() => {
				void tidy();
				// also where no backup runs any more that would do it
				if (w.clock() - looked >= ARCHIVES_EVERY_MS) void dropArchives();
			}, STAGING_MAX_AGE_MS);
			tidying.unref();
			// The swap that restarted neo writes its result after it has asked neo whether it answers, so the file may come a few
			// seconds after this start; a swap that was refused leaves neo running and its result comes at any time after the job.
			if (timer) clearInterval(timer);
			timer = setInterval(() => {
				if (looking) return;
				looking = true;
				void look().finally(() => {
					looking = false;
				});
			}, REPORT_EVERY_MS);
			timer.unref();
		},
	};
}
