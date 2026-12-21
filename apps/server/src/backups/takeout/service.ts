import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	type ICloudImmichTarget,
	type JobView,
	type MountName,
	NeoError,
	type StorageLayout,
	suggestTakeout,
	TAKEOUT_ERROR_TEXT,
	TakeoutActive,
	TakeoutApplyInput,
	type TakeoutApplySummary,
	TakeoutDuplicateGroupsInput,
	type TakeoutDuplicatePage,
	type TakeoutDuplicateScope,
	type TakeoutDuplicates,
	type TakeoutFolderList,
	TakeoutFoldersInput,
	TakeoutImmichConnectInput,
	type TakeoutJobKind,
	TakeoutLocation,
	TakeoutPlanMakeInput,
	type TakeoutPlanPage,
	TakeoutPlanRowsInput,
	type TakeoutPlanSummary,
	TakeoutRecheckInput,
	type TakeoutReportCategory,
	type TakeoutReportFilter,
	type TakeoutReportPage,
	type TakeoutReportRow,
	TakeoutReportRowsInput,
	type TakeoutReportTiles,
	TakeoutSetFoldersInput,
	type TakeoutSettings,
	TakeoutStackInput,
	type TakeoutSuggestions,
	type TakeoutSurvey,
	TakeoutUndoInput,
	TakeoutUnstackInput,
	type TakeoutView,
	takeoutFoldersProblem,
	takeoutPlace,
} from "@neo/shared";
import type { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { StorageService } from "../../storage/service.js";
import { immichTargets, isImmich } from "../icloud/immich.js";
import { assertTakeoutFree } from "./busy.js";
import {
	type DuplicateCsvRow,
	type IndexReader,
	IndexRefused,
	openIndex,
} from "./index-reader.js";
import { TAKEOUT_LABEL } from "./jobs.js";
import { stateFile } from "./live.js";
import type { TakeoutMover } from "./move.js";
import {
	archiveDisk,
	checkArchive,
	checkSource,
	listFolders,
	locationPlace,
	makeFolder,
	overlapRefused,
	overlaps,
	pathOf,
	rootOf,
	type TakeoutDeps,
	TakeoutError,
} from "./paths.js";
import { assertICloudSettled } from "./repair-jobs.js";
import {
	indexDir,
	indexFile,
	parseJson,
	readCapped,
	readSurvey,
} from "./result-file.js";
import type { TakeoutStore } from "./store.js";

// What the panel does with the Google Photos import. Choosing folders is confirmed by the router; this checks what is chosen
// before it is stored, so that the first run does not find out. A name from the owner's folder leaves this class only through
// `parts` (the router lets only a panel session ask).

export interface TakeoutServiceDeps {
	store: TakeoutStore;
	jobs: Pick<
		JobService,
		"start" | "activeParams" | "dirOf" | "watch" | "get" | "list" | "cancel"
	>;
	paths: TakeoutDeps;
	storage?: Pick<StorageService, "list" | "ensureMounted"> | undefined;
	docker: Pick<DockerDriver, "containers" | "containerAction">;
	/** The restic repository's folder, which neither folder may be in; null when there is none. */
	repositoryDir: () => Promise<string | null>;
	/** Every folder of the iCloud archive (legacy, or Drive and Photos on a share); empty when iCloud is not connected. */
	icloudFolders: () => string[];
	/** The folders of the iCloud archive that are in the login user's home folder (names below it). */
	icloudHomeFolders?: () => string[];
	/** The storage layout (which share is the Home share). Absent: none is set. */
	layout?: () => StorageLayout;
	/** Who the worker is for a copy at this place (`planWho`): `user` and `groupAdd` for the login user, nothing for neo. */
	workerUser?: (
		archive: TakeoutLocation,
	) => Promise<{ user?: string; groupAdd?: number[] }>;
	/** `/var/lib/neo/takeout`. */
	stateDir: string;
	/** When the iCloud archive's last copy ended; null when there was none. */
	icloudLastRunAt?: () => number | null;
	/** The iCloud archive a repair writes (its folder, and the folder a unit may write); null when iCloud is not connected. */
	icloudArchive?: () => { path: string; root?: string } | null;
	/** Whether iCloud is copied now and whether its last photo run did not end well (a repair is refused then). */
	icloudCopy?: () => {
		running: boolean;
		lastRunAt: number | null;
		unfinished?: boolean;
	};
	/** The Immich the repair talks to (D14: the iCloud item's, else the one made in the Repair tab); null: a repair is files only. */
	immich?: () => {
		container: string;
		project?: string | null;
		source: "icloud" | "takeout";
	} | null;
	/** The vault secret of the Immich key made in the Repair tab. */
	immichKey?: { put: (key: string) => void; delete: () => void };
	clock?: () => number;
	/** The index to read the report from; the real one by default (the mock host has a fixed report instead). */
	openIndex?: () => IndexReader | null;
}

const invalid = (error: unknown): never => {
	if (error instanceof TakeoutError)
		throw new NeoError("INVALID", error.message);
	throw error;
};

const ACTIVE_KINDS = [
	"survey",
	"import",
	"audit",
	"plan",
	"apply",
	"undo",
	"close",
	"duplicates",
] as const satisfies readonly TakeoutJobKind[];

/** An apply that went on to a stop, a failure or the Immich part is gone on with by the next apply of the same plan. */
const RESUMABLE = new Set(["running", "files", "stopped", "failed"]);

const REPAIR_WRITES_TWO_OWNERS =
	"A repair writes in the Google Photos copy and in the iCloud archive. The copy is yours (in the home folder or on the Home share), and the iCloud archive is still in one folder that only neod can write, so no single user can write both. Nothing was changed. Keep the copy in a folder neod owns (undo the move, or choose a folder on another share) until iCloud and Google Photos use the new folders.";
const REPORT_FIRST = "Make the photos report first (the Report tab).";

/** What the page may read from a job's `state.json`; anything else in the file is left out. */
const Shown = TakeoutActive.pick({
	steps: true,
	phase: true,
	percent: true,
	lines: true,
	progress: true,
}).partial();

export class TakeoutService {
	/** "Move..." for the copy; wired with the service (`wiring.ts`). */
	move: TakeoutMover | undefined;

	constructor(private readonly d: TakeoutServiceDeps) {}

	/** One start at a time: the check that nothing runs and the start of the job are one step (two fast clicks queue no pair). */
	private starting: Promise<unknown> = Promise.resolve();
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.starting.then(work, work);
		this.starting = run.catch(() => undefined);
		return run;
	}

	// ---- reading ----

	async view(): Promise<TakeoutView> {
		const state = this.d.store.state();
		const settings = state.settings;
		// a copy in the home folder is named through the file helper; when it is away the page just has no path
		const archive = settings
			? await pathOf(this.d.paths, settings.archive).catch(() => null)
			: null;
		return {
			available: true,
			reason: null,
			settings,
			archivePath: archive,
			disk:
				settings && archive
					? await archiveDisk(this.d.paths, settings.archive, archive).catch(
							() => null,
						)
					: null,
			survey: state.survey,
			lastImport: state.lastImport,
			active: await this.active(),
			audit: state.audit,
			auditFailed: state.auditFailed,
			auditStale: this.stale(state.audit),
			planFailed: this.planFailed(),
			...this.repair(state),
			immich: this.immichState(),
		};
	}

	private immichState(): TakeoutView["immich"] {
		const found = this.d.immich?.() ?? null;
		return {
			connected: found !== null,
			container: found?.container ?? null,
			source: found?.source ?? null,
			own: this.d.store.settings()?.immich != null,
		};
	}

	// ---- the Immich of the repair (D14) ----

	/** The Immich servers of this host and whether they see the iCloud archive's photos (the same list the iCloud item shows). */
	async immichTargets(): Promise<ICloudImmichTarget[]> {
		const icloud = this.d.icloudArchive?.() ?? null;
		if (!icloud) return [];
		return immichTargets(
			await this.d.docker.containers({ all: true }),
			join(icloud.path, "Photos"),
		);
	}

	/**
	 * Connects the repair to an Immich of this host when the iCloud item has none (D14). The key is sealed in the vault and is in no
	 * reply, log or audit line. The container is looked at again: the key is only ever sent to a container that still has the compose
	 * project and service noted here.
	 */
	async immichConnect(
		input: z.input<typeof TakeoutImmichConnectInput>,
	): Promise<void> {
		const { key, ...chosen } = TakeoutImmichConnectInput.parse(input);
		const settings = this.need();
		if (this.d.immich?.()?.source === "icloud")
			throw new NeoError(
				"CONFLICT",
				"The iCloud item is connected to an Immich: the repair uses that one.",
			);
		if (!this.d.immichKey)
			throw new NeoError("UNAVAILABLE", "This host cannot keep a key");
		const found = (await this.d.docker.containers({ all: true })).find(
			(c) => c.name === chosen.container,
		);
		if (!found || !isImmich(found))
			throw new NeoError(
				"INVALID",
				`${chosen.container} is not an Immich server on this host`,
			);
		this.d.immichKey.put(key);
		this.d.store.patch({
			settings: {
				...settings,
				immich: {
					...chosen,
					project: found.project ?? null,
					service: found.service ?? null,
				},
			},
		});
	}

	/** Forgets the connection made in the Repair tab and its key; the repair is files only again (unless the iCloud item has one). */
	async immichDisconnect(): Promise<void> {
		const settings = this.d.store.settings();
		this.d.immichKey?.delete();
		if (settings?.immich)
			this.d.store.patch({ settings: { ...settings, immich: null } });
	}

	/**
	 * Why a repair cannot be made from the report as it is, in words for the owner; null when it can. The worker checks the same
	 * again over the index (it never trusts what the server said).
	 */
	repairBlocked(state = this.d.store.state()): string | null {
		const { audit, settings } = state;
		if (!settings?.archiveId) return "Import the photos first.";
		if (!audit) return REPORT_FIRST;
		if (audit.icloud !== "ok")
			return "The report did not read the iCloud archive completely. Look again once iCloud is copied.";
		if (audit.copying)
			return "iCloud was being copied while the report was made. Look again.";
		if (this.stale(audit))
			return "iCloud was copied after the report was made. Look again.";
		const copy = this.d.icloudCopy?.();
		if (copy?.running) return TAKEOUT_ERROR_TEXT.icloud_busy;
		if (copy?.unfinished)
			return "The last iCloud copy did not end well, so its photo list may be old. Copy iCloud again, then look again.";
		return null;
	}

	/** The newest preview if it is of the report as it is now, and the repairs; the index is only read. */
	private repair(
		state: ReturnType<TakeoutStore["state"]>,
	): Pick<TakeoutView, "plan" | "applies" | "repairBlocked"> {
		const repairBlocked = this.repairBlocked(state);
		if (!state.settings?.archiveId || !state.audit)
			return { plan: null, applies: [], repairBlocked };
		let index: IndexReader | null = null;
		try {
			index = this.openReport();
			if (!index) return { plan: null, applies: [], repairBlocked };
			const plan = this.current(index, index.latestPlan());
			return { plan, applies: index.applies(), repairBlocked };
		} catch {
			// an index that cannot be read is said by the report; the rest of the page does not depend on it
			return { plan: null, applies: [], repairBlocked };
		} finally {
			index?.close();
		}
	}

	/** A preview is current while it is of the report that is there and iCloud was not copied after it. */
	private current(
		index: IndexReader,
		plan: TakeoutPlanSummary | null,
	): TakeoutPlanSummary | null {
		if (!plan) return null;
		const at = index.reportTiles()?.at;
		if (at === undefined || plan.auditAt !== at) return null;
		const copied = this.d.icloudLastRunAt?.() ?? null;
		return copied !== null && copied > plan.at ? null : plan;
	}

	/** Why the newest preview run failed: the job is gone from the page by then, so the page needs it said. */
	private planFailed(): string | null {
		const last = this.d.jobs.list({ kind: "takeout.plan" })[0];
		return last?.state === "failed" ? last.message.slice(0, 400) : null;
	}

	/** iCloud was copied after the report was made (the report is of an older archive). */
	private stale(audit: TakeoutView["audit"]): boolean {
		const copied = this.d.icloudLastRunAt?.() ?? null;
		return audit !== null && copied !== null && copied > audit.at;
	}

	/** The Google Photos job that runs now, with what it last said about itself. */
	private async active(): Promise<TakeoutView["active"]> {
		for (const kind of ACTIVE_KINDS) {
			const row = this.d.jobs.activeParams(`takeout.${kind}`)[0];
			if (!row) continue;
			// `state.json` is the job's own (see `live.ts`); one that is not in this shape shows as a job that has said nothing yet
			const shown = Shown.safeParse(
				parseJson(
					await readCapped(stateFile(this.d.jobs.dirOf(row.id)), 1024 * 1024),
				),
			);
			return {
				jobId: row.id,
				kind,
				steps: shown.data?.steps ?? [],
				phase: shown.data?.phase ?? null,
				percent: shown.data?.percent ?? null,
				lines: shown.data?.lines ?? [],
				progress: shown.data?.progress ?? null,
			};
		}
		return null;
	}

	/** The parts of the last survey, with their names: the panel's. */
	parts(): Promise<TakeoutSurvey | null> {
		return readSurvey(this.d.stateDir);
	}

	// ---- checks ----

	private need(): TakeoutSettings {
		const settings = this.d.store.settings();
		if (!settings) throw new NeoError("NOT_FOUND", "Choose the folders first");
		return settings;
	}

	private idle(): void {
		// the copy is being moved: its folder is not the one to choose from now on
		if (this.d.jobs.activeParams("takeout.move").length > 0)
			throw new NeoError(
				"CONFLICT",
				"busy: the Google Photos copy is being moved",
			);
		for (const kind of ACTIVE_KINDS)
			if (this.d.jobs.activeParams(`takeout.${kind}`).length > 0)
				throw new NeoError(
					"CONFLICT",
					"Stop the running Google Photos job first (or wait until it has ended)",
				);
	}

	private async shareUp(share: MountName | null): Promise<void> {
		if (share === null) return;
		const storage = this.d.storage;
		const there = (await storage?.list())?.some(
			(m) => m.spec.name === share && !m.foreign,
		);
		if (!storage || !there)
			throw new NeoError("NOT_FOUND", `No NAS share named ${share}`);
		await storage.ensureMounted(share);
	}

	/** A folder job, waited for: `/srv` is root's and the server's sandbox writes neither there nor on a share. */
	private async folderJob(loc: TakeoutLocation): Promise<void> {
		const root = rootOf(this.d.paths.roots, loc);
		if (root === null)
			throw new NeoError("INVALID", "A folder in the home folder needs no job");
		const job = await this.d.jobs.start("takeout.folder", { ...loc, root });
		const view = await new Promise<JobView>((resolve) => {
			const off = this.d.jobs.watch(job.id, (v) => {
				if (!isFinal(v.state)) return;
				queueMicrotask(() => off());
				resolve(v);
			});
		});
		if (view.state !== "succeeded")
			throw new NeoError("INVALID", view.message || "The folder was not made");
	}

	// ---- choosing ----

	/** What the page offers a new import: the Takeout in Downloads, the copy next to the iCloud photos. */
	suggestions(): TakeoutSuggestions {
		return suggestTakeout(this.d.layout?.() ?? EMPTY_STORAGE_LAYOUT);
	}

	async folders(
		input: z.input<typeof TakeoutFoldersInput>,
	): Promise<TakeoutFolderList> {
		const parsed = TakeoutFoldersInput.parse(input);
		await this.shareUp(parsed.share);
		return listFolders(this.d.paths, parsed, parsed.folder).catch(invalid);
	}

	async createFolder(loc: TakeoutLocation): Promise<void> {
		const parsed = TakeoutLocation.parse(loc);
		await this.shareUp(parsed.share);
		// a folder in the home folder is made by the login user through the file helper; the others by a job (`/srv` is root's
		// and the server's sandbox writes neither there nor on a share)
		if (takeoutPlace(parsed) === "home")
			await makeFolder(this.d.paths, parsed).catch(invalid);
		else await this.folderJob(parsed);
	}

	/**
	 * The Takeout folder and the folder of neo's copy, checked and stored. A different copy folder starts over (the index says
	 * what one copy holds); a different Takeout folder only needs a new look.
	 */
	async setFolders(
		input: z.input<typeof TakeoutSetFoldersInput>,
	): Promise<void> {
		const next = TakeoutSetFoldersInput.parse(input);
		this.idle();
		const old = this.d.store.settings();
		await this.shareUp(next.source.share);
		await this.shareUp(next.archive.share);
		const sandboxed = { ...this.d.paths, sandboxed: true };
		const problem = takeoutFoldersProblem(
			next.source,
			next.archive,
			this.d.layout?.() ?? EMPTY_STORAGE_LAYOUT,
		);
		if (problem) throw new NeoError("INVALID", problem);
		const source = await checkSource(sandboxed, next.source).catch(invalid);
		const archivePath = (
			await locationPlace(this.d.paths, next.archive).catch(invalid)
		).host;
		const sameArchive =
			old !== null &&
			(await locationPlace(this.d.paths, old.archive).catch(() => null))
				?.host === archivePath;
		// before the copy folder is looked into: a folder that holds the Takeout is "inside", not "not empty"
		const refused = overlapRefused([
			source.path,
			archivePath,
			...this.d.icloudFolders(),
			...(await this.icloudHomeFolders()),
		]);
		if (refused) throw new NeoError("INVALID", TAKEOUT_ERROR_TEXT[refused]);
		const archive = await checkArchive(
			sandboxed,
			next.archive,
			sameArchive ? old.archiveId : null,
		).catch(invalid);
		const repository = await this.d.repositoryDir();
		if (repository && overlaps(archive.path, repository))
			throw new NeoError(
				"INVALID",
				"The copy cannot be in the folder of the backup repository",
			);
		const sameSource =
			old !== null &&
			(await locationPlace(this.d.paths, old.source).catch(() => null))
				?.host ===
				(await locationPlace(this.d.paths, next.source).catch(() => null))
					?.host;
		if (!sameArchive || !sameSource) {
			await rm(join(this.d.stateDir, "survey.json"), { force: true });
			this.d.store.patch({ survey: null });
		}
		if (!sameArchive) {
			// the whole folder the worker had: whatever it left next to the index goes too (a link is removed, not followed)
			await rm(indexDir(this.d.stateDir), { recursive: true, force: true });
			this.d.store.patch({
				lastImport: null,
				audit: null,
				auditFailed: null,
			});
		}
		this.d.store.patch({
			settings: {
				source: next.source,
				archive: next.archive,
				archiveId: sameArchive ? (old?.archiveId ?? null) : null,
				immich: old?.immich ?? null,
			},
		});
	}

	// ---- running ----

	async survey(): Promise<{ jobId: string }> {
		const settings = this.need();
		await this.shareUp(settings.source.share);
		const source = await checkSource(
			{ ...this.d.paths, sandboxed: true },
			settings.source,
		).catch(invalid);
		const who = await this.who();
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, []);
			const job = await this.d.jobs.start("takeout.survey", {
				source: source.path,
				...who,
			});
			return { jobId: job.id };
		});
	}

	async import(): Promise<{ jobId: string }> {
		const settings = this.need();
		await this.shareUp(settings.source.share);
		await this.shareUp(settings.archive.share);
		const sandboxed = { ...this.d.paths, sandboxed: true };
		const source = await checkSource(sandboxed, settings.source).catch(invalid);
		const archive = await checkArchive(
			sandboxed,
			settings.archive,
			settings.archiveId,
		).catch(invalid);
		const refused = overlapRefused([
			source.path,
			archive.path,
			...this.d.icloudFolders(),
			...(await this.icloudHomeFolders()),
		]);
		if (refused) throw new NeoError("INVALID", TAKEOUT_ERROR_TEXT[refused]);
		// a copy in the home folder: this is where its disk can be looked at (the job unit cannot look into the home folder)
		const disk = await archiveDisk(
			this.d.paths,
			settings.archive,
			archive.path,
		);
		if (disk && disk.freeBytes < disk.reserveBytes) {
			const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
			throw new NeoError(
				"INVALID",
				`${TAKEOUT_ERROR_TEXT.storage_full} The disk of the copy has ${gb(disk.freeBytes)} free and neod keeps ${gb(disk.reserveBytes)} free for itself.`,
			);
		}
		const who = await this.who();
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [archive.path]);
			const job = await this.d.jobs.start("takeout.import", {
				source: source.path,
				archive: archive.path,
				root: rootOf(this.d.paths.roots, settings.archive),
				...(takeoutPlace(settings.archive) === "home" && disk
					? { reserveBytes: disk.reserveBytes }
					: {}),
				...who,
			});
			return { jobId: job.id };
		});
	}

	// ---- who the worker is ----

	/**
	 * The job parameters that say who the worker is (nothing for neo; the login user with the group `neo-stacks` when the copy is
	 * theirs). Every run of the import has the same one.
	 */
	private async who(): Promise<{ user?: string; groupAdd?: number[] }> {
		const settings = this.need();
		try {
			return (await this.d.workerUser?.(settings.archive)) ?? {};
		} catch (error) {
			if (error instanceof RangeError)
				throw new NeoError(
					"UNAVAILABLE",
					"The login user or the group neo-stacks is not known on this host, so the copy cannot be written for them.",
				);
			throw error;
		}
	}

	/**
	 * A repair (and taking one back) writes in the copy and in the iCloud archive, and one container is one user. An iCloud archive of
	 * the old kind (one folder) is neod's own (`neo:neo-stacks`, group read only), so a copy that is the login user's cannot be
	 * repaired with it: it is said before anything is changed, never half done. Reading it (the report, the preview, duplicates) is
	 * fine. Until Takeout reads the new iCloud folders (the photo sources), the way out is a copy that neo writes.
	 */
	private async assertRepairCanWrite(): Promise<void> {
		if (!(this.d.icloudArchive?.() ?? null)) return;
		const who = await this.who();
		if (who.user !== undefined)
			throw new NeoError("CONFLICT", REPAIR_WRITES_TWO_OWNERS);
	}

	private whoIn(where: { user?: string; groupAdd?: number[] }): {
		user?: string;
		groupAdd?: number[];
	} {
		return {
			...(where.user !== undefined ? { user: where.user } : {}),
			...(where.groupAdd !== undefined ? { groupAdd: where.groupAdd } : {}),
		};
	}

	/** The folders of the iCloud archive that are in the login user's home folder, as paths (named by the file helper). */
	private async icloudHomeFolders(): Promise<string[]> {
		const names = this.d.icloudHomeFolders?.() ?? [];
		if (names.length === 0 || !this.d.paths.home) return [];
		const base = (await this.d.paths.home.targets.home()).path;
		return names.map((folder) => {
			const path = join(base, folder);
			return this.d.paths.home?.hostPath?.(path) ?? path;
		});
	}

	/** The report again, from the index and the iCloud archive as they are now. */
	async audit(): Promise<{ jobId: string }> {
		const settings = this.need();
		if (!settings.archiveId)
			throw new NeoError("CONFLICT", "Import the photos first");
		await this.shareUp(settings.archive.share);
		const archive = await checkArchive(
			{ ...this.d.paths, sandboxed: true },
			settings.archive,
			settings.archiveId,
		).catch(invalid);
		const who = await this.who();
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [archive.path]);
			const job = await this.d.jobs.start("takeout.audit", {
				archive: archive.path,
				...who,
			});
			return { jobId: job.id };
		});
	}

	// ---- the repair ----

	/** What a repair needs to start: the checked folders, the report it is made from, and nothing running. */
	private async repairInputs(): Promise<{
		archive: string;
		root: string | null;
		icloud: string;
		icloudRoot: string;
		user?: string;
		groupAdd?: number[];
	}> {
		const settings = this.need();
		if (!settings.archiveId)
			throw new NeoError("CONFLICT", "Import the photos first");
		const icloud = this.d.icloudArchive?.() ?? null;
		if (!icloud)
			throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.report_unusable);
		await this.shareUp(settings.archive.share);
		const archive = await checkArchive(
			{ ...this.d.paths, sandboxed: true },
			settings.archive,
			settings.archiveId,
		).catch(invalid);
		return {
			archive: archive.path,
			root: rootOf(this.d.paths.roots, settings.archive),
			icloud: icloud.path,
			icloudRoot: icloud.root ?? icloud.path,
			...(await this.who()),
		};
	}

	/** Makes the preview of the repair: what would change, nothing is written but neo's own index. */
	async plan(
		input: z.input<typeof TakeoutPlanMakeInput>,
	): Promise<{ jobId: string }> {
		const { options } = TakeoutPlanMakeInput.parse(input);
		const blocked = this.repairBlocked();
		if (blocked) throw new NeoError("CONFLICT", blocked);
		const where = await this.repairInputs();
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [where.archive, where.icloud], {
				icloud: true,
			});
			const job = await this.d.jobs.start("takeout.plan", {
				archive: where.archive,
				icloud: where.icloud,
				options,
				...this.whoIn(where),
			});
			return { jobId: job.id };
		});
	}

	/** One page of the preview's rows (names from the owner's folder: the panel's only). */
	planRows(input: z.input<typeof TakeoutPlanRowsInput>): TakeoutPlanPage {
		const { planId, kind, after, limit } = TakeoutPlanRowsInput.parse(input);
		const index = this.openReport();
		if (!index) return { rows: [], next: null };
		try {
			return index.planRows(planId, kind, after, limit);
		} finally {
			index.close();
		}
	}

	/**
	 * Applies the preview the owner confirmed. Everything is looked at again here: the preview is of the report that is there, the
	 * digest is the one the owner saw, iCloud is settled; the first repair ever is the try on 20 items.
	 */
	async apply(input: z.input<typeof TakeoutApplyInput>): Promise<{
		jobId: string;
		applyId: string;
	}> {
		const { planId, digest, first20 } = TakeoutApplyInput.parse(input);
		await this.assertRepairCanWrite();
		const blocked = this.repairBlocked();
		if (blocked) throw new NeoError("CONFLICT", blocked);
		const where = await this.repairInputs();
		const index = this.openReport();
		let applyId: string;
		try {
			if (!index) throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.plan_stale);
			const plan = this.current(index, index.latestPlan());
			if (!plan || plan.id !== planId || plan.digest !== digest)
				throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.plan_stale);
			const applies = index.applies();
			if (applies.length === 0 && !first20)
				throw new NeoError(
					"CONFLICT",
					"The first repair is a try on 20 photos. Apply that first, look at the result, then apply the rest.",
				);
			if (applies.some((a) => a.state === "undoing"))
				throw new NeoError(
					"CONFLICT",
					"A repair is being taken back and is not finished. Take it back again (with Immich connected, or finish without Immich) before a new repair.",
				);
			const open = applies.find(
				(a) => a.planId === plan.id && !a.undone && RESUMABLE.has(a.state),
			);
			if (open) {
				// an unfinished repair is gone on with, by the same choice: the other one would be a second repair beside it
				if (open.first20 !== first20)
					throw new NeoError(
						"CONFLICT",
						open.first20
							? 'The try on 20 photos is not finished. Finish it with "Try on 20 photos", or take it back, before applying to all.'
							: 'The repair of all photos is not finished. Finish it with "Apply to all", or take it back first.',
					);
				applyId = open.id;
			} else {
				// no empty repair: one with nothing to do would become the newest and block taking back the real one
				if ((first20 ? plan.leftFirst : plan.left) === 0)
					throw new NeoError(
						"CONFLICT",
						applies.some(
							(a) => a.planId === plan.id && !a.undone && a.pending > 0,
						)
							? 'Everything in this preview is done. Immich has not shown some dates yet: use "Check Immich again" in the list of repairs.'
							: first20 && plan.left > 0
								? "The first 20 photos of this preview are done. Apply to all to do the rest."
								: "Everything in this preview is done already.",
					);
				applyId = randomBytes(10).toString("hex");
			}
		} finally {
			index?.close();
		}
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [where.archive, where.icloud], {
				icloud: true,
			});
			// a copy in the home folder: this is where its disk can be looked at (the unit cannot), and the sidecars need room
			const disk = await archiveDisk(
				this.d.paths,
				this.need().archive,
				where.archive,
			);
			const job = await this.d.jobs.start("takeout.apply", {
				...where,
				...(disk ? { reserveBytes: disk.reserveBytes } : {}),
				planId,
				digest,
				applyId,
				first20,
			});
			return { jobId: job.id, applyId };
		});
	}

	/**
	 * Asks Immich again about the photos a repair had pending (it had not shown the new dates yet). It is the same repair, the same id:
	 * no file is written and no new repair is made (one with nothing to do would hide the real one from "take it back").
	 */
	async recheck(input: z.input<typeof TakeoutRecheckInput>): Promise<{
		jobId: string;
	}> {
		const { applyId } = TakeoutRecheckInput.parse(input);
		if (!this.d.immich?.())
			throw new NeoError(
				"CONFLICT",
				"Immich is not connected, so there is nothing to ask. Connect Immich first.",
			);
		const where = await this.repairInputs();
		assertICloudSettled(this.d.icloudCopy?.(), false);
		const index = this.openReport();
		let found: TakeoutApplySummary | undefined;
		try {
			found = (index?.applies() ?? []).find((a) => a.id === applyId);
			if (!found) throw new NeoError("NOT_FOUND", "There is no such repair");
			if (found.undone)
				throw new NeoError("CONFLICT", "This repair was taken back already");
			if (found.state === "undoing")
				throw new NeoError(
					"CONFLICT",
					"This repair is being taken back and is not finished. Take it back again to finish it.",
				);
			if (found.state === "damaged")
				throw new NeoError(
					"CONFLICT",
					"The record of this repair is damaged, so Immich cannot be asked about it. Take it back again, or close it.",
				);
			if (found.state !== "done")
				throw new NeoError(
					"CONFLICT",
					"This repair is not finished: apply it again to go on.",
				);
			if (found.pending === 0)
				throw new NeoError(
					"CONFLICT",
					"Immich has shown every date of this repair.",
				);
		} finally {
			index?.close();
		}
		const repair = found;
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [where.archive, where.icloud], {
				icloud: true,
			});
			const job = await this.d.jobs.start("takeout.apply", {
				...where,
				planId: repair.planId,
				// the file step does not run, so nothing checks the digest
				digest: "0".repeat(64),
				applyId: repair.id,
				first20: repair.first20,
				recheck: true,
			});
			return { jobId: job.id };
		});
	}

	/** Takes a repair back: only the newest one that is not undone. */
	async undo(input: z.input<typeof TakeoutUndoInput>): Promise<{
		jobId: string;
	}> {
		const { applyId, withoutImmich, close } = TakeoutUndoInput.parse(input);
		if (close && withoutImmich)
			throw new NeoError(
				"INVALID",
				"Close a damaged repair, or finish one without Immich: not both.",
			);
		// closing changes one row of neo's own index: it needs neither archive, and does not wait for iCloud
		if (!close) await this.assertRepairCanWrite();
		const where = close ? null : await this.repairInputs();
		// iCloud is settled for the restore too: the iCloud worker must not write the sidecars while they are put back
		if (!close) assertICloudSettled(this.d.icloudCopy?.(), false);
		const index = this.openReport();
		let planId: string;
		try {
			const apply = (index?.applies() ?? []).find((a) => a.id === applyId);
			if (!apply) throw new NeoError("NOT_FOUND", "There is no such repair");
			if (apply.undone)
				throw new NeoError("CONFLICT", "This repair was taken back already");
			// closing changes no file, so it does not wait for the newer repairs
			if (close) {
				if (apply.state !== "damaged")
					throw new NeoError(
						"CONFLICT",
						"Only a repair whose record is damaged can be closed.",
					);
			} else if (!apply.undoable)
				throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.undo_blocked);
			if (withoutImmich && apply.state !== "undoing")
				throw new NeoError(
					"CONFLICT",
					"Only a repair that is taken back and waits for Immich can be finished without it.",
				);
			planId = apply.planId;
		} finally {
			index?.close();
		}
		return this.exclusive(async () => {
			if (close || !where) {
				assertTakeoutFree(this.d.jobs, []);
				const job = await this.d.jobs.start("takeout.close", {
					applyId,
					...(await this.who()),
				});
				return { jobId: job.id };
			}
			assertTakeoutFree(this.d.jobs, [where.archive, where.icloud], {
				icloud: true,
			});
			const job = await this.d.jobs.start("takeout.undo", {
				...where,
				planId,
				applyId,
				withoutImmich,
			});
			return { jobId: job.id };
		});
	}

	// ---- duplicates (spec 10) ----

	/** The counts of the duplicate groups, what Immich said when it was last asked, and the stacking runs. Counts only. */
	duplicates(): TakeoutDuplicates {
		const found = this.d.immich?.() ?? null;
		const index = this.openReport();
		const read = (() => {
			try {
				return index?.duplicates() ?? null;
			} finally {
				index?.close();
			}
		})();
		return {
			builtAt: read?.builtAt ?? null,
			scopes: read?.scopes ?? {
				takeout: { groups: 0, extra: 0 },
				icloud: { groups: 0, extra: 0 },
				across: { groups: 0, extra: 0 },
			},
			immich: read?.immich ?? null,
			runs: read?.runs ?? [],
			connected: found !== null,
			immichProject: found?.project ?? null,
		};
	}

	/** One page of a scope's groups (names from the owner's folder: the panel's only). */
	duplicateGroups(
		input: z.input<typeof TakeoutDuplicateGroupsInput>,
	): TakeoutDuplicatePage {
		const { scope, after, limit } = TakeoutDuplicateGroupsInput.parse(input);
		const index = this.openReport();
		if (!index)
			return { groups: [], next: null, total: after === null ? 0 : null };
		try {
			return index.duplicateGroups(scope, after, limit);
		} finally {
			index.close();
		}
	}

	/** The flat rows of one scope (or all) for the CSV, from one snapshot of the index; null when there is no index. */
	openDuplicatesCsv(): {
		rows: (scope: TakeoutDuplicateScope) => Iterable<DuplicateCsvRow>;
		close: () => void;
	} | null {
		const index = this.openReport();
		if (!index) return null;
		try {
			index.snapshot();
		} catch (error) {
			index.close();
			throw error;
		}
		return {
			rows: (scope) => index.duplicateAll(scope),
			close: () => index.close(),
		};
	}

	private async duplicatesStart(params: {
		action: "check" | "stack" | "unstack";
		runId?: string;
		builtAt?: number;
	}): Promise<{ jobId: string }> {
		if (!this.d.immich?.())
			throw new NeoError(
				"CONFLICT",
				"Immich is not connected. Connect Immich first (the Repair tab).",
			);
		const where = await this.repairInputs();
		return this.exclusive(async () => {
			assertTakeoutFree(this.d.jobs, [where.archive, where.icloud], {
				icloud: true,
			});
			const job = await this.d.jobs.start("takeout.duplicates", {
				archive: where.archive,
				icloud: where.icloud,
				...this.whoIn(where),
				...params,
			});
			return { jobId: job.id };
		});
	}

	/** Asks Immich which of the Takeout's files it holds already and what it calls duplicates. Reads only. */
	duplicatesCheck(): Promise<{ jobId: string }> {
		return this.duplicatesStart({ action: "check" });
	}

	/**
	 * Stacks the iCloud archive's exact duplicates in Immich: the groups the owner saw (`builtAt` says which report). Nothing is
	 * deleted; the run can be taken apart again.
	 */
	async duplicatesStack(
		input: z.input<typeof TakeoutStackInput>,
	): Promise<{ jobId: string; runId: string }> {
		const { builtAt } = TakeoutStackInput.parse(input);
		const shown = this.duplicates();
		if (shown.builtAt !== builtAt)
			throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.plan_stale);
		if (shown.scopes.icloud.groups === 0)
			throw new NeoError(
				"CONFLICT",
				"The iCloud archive has no exact duplicates to stack.",
			);
		const runId = randomBytes(10).toString("hex");
		const started = await this.duplicatesStart({
			action: "stack",
			runId,
			builtAt,
		});
		return { jobId: started.jobId, runId };
	}

	/** Takes a stacking run apart: only the stacks neo made, and only while they are as neo made them. */
	async duplicatesUnstack(
		input: z.input<typeof TakeoutUnstackInput>,
	): Promise<{ jobId: string }> {
		const { runId } = TakeoutUnstackInput.parse(input);
		const run = this.duplicates().runs.find((r) => r.id === runId);
		if (!run) throw new NeoError("NOT_FOUND", "There is no such stacking run");
		if (run.undone)
			throw new NeoError("CONFLICT", "This run was taken apart already");
		if (run.state === "damaged")
			throw new NeoError("CONFLICT", TAKEOUT_ERROR_TEXT.stack_record_damaged);
		return this.duplicatesStart({ action: "unstack", runId });
	}

	// ---- the report (names from the owner's folder: the panel's only) ----

	/** The index, or null when there is none yet. A file that is not neo's is said, not read. */
	private openReport(): IndexReader | null {
		try {
			if (this.d.openIndex) return this.d.openIndex();
			return openIndex(indexFile(this.d.stateDir));
		} catch (error) {
			if (error instanceof IndexRefused) {
				if (error.reason === "missing") return null;
				throw new NeoError("UNAVAILABLE", error.message);
			}
			throw error;
		}
	}

	/** The tiles of the last finished audit; null while there is none. */
	reportTiles(): TakeoutReportTiles | null {
		const index = this.openReport();
		if (!index) return null;
		try {
			const tiles = index.reportTiles();
			const audit = this.d.store.state().audit;
			// what neo saw of iCloud while the worker ran is the server's to say
			return tiles && audit
				? {
						...tiles,
						at: audit.at,
						copying: audit.copying,
						zoneFallback: audit.zoneFallback,
					}
				: tiles;
		} finally {
			index.close();
		}
	}

	/** One page of a list. Nothing before a finished audit: a list that is being made is not shown half. */
	reportRows(input: z.input<typeof TakeoutReportRowsInput>): TakeoutReportPage {
		const { category, filter, after, limit } =
			TakeoutReportRowsInput.parse(input);
		const index = this.openReport();
		const empty = { rows: [], next: null, total: 0 };
		if (!index) return empty;
		try {
			if (!index.reportTiles()) return empty;
			return index.reportRows(category, filter, after, limit);
		} finally {
			index.close();
		}
	}

	/**
	 * The rows of the lists for the CSV, all from one index and one snapshot of it (one report: an audit that ends in the middle of
	 * the download does not mix two), with the way to close it; null when there is no finished audit.
	 */
	openCsv(filter: TakeoutReportFilter): {
		rows: (category: TakeoutReportCategory) => Iterable<TakeoutReportRow>;
		close: () => void;
	} | null {
		const index = this.openReport();
		if (!index) return null;
		try {
			index.snapshot();
			if (!index.reportTiles()) {
				index.close();
				return null;
			}
		} catch (error) {
			// a failed read must not leave the handle open with its read transaction pinning the WAL
			index.close();
			throw error;
		}
		return {
			rows: (category) => index.reportAll(category, filter),
			close: () => index.close(),
		};
	}

	/** Asks the running job to stop; the worker commits what it has and ends. */
	async stop(): Promise<void> {
		const running = (await this.active())?.jobId;
		if (!running)
			throw new NeoError("CONFLICT", "No Google Photos job is running");
		await this.d.jobs.cancel(running);
	}

	/**
	 * Removes what jobs that are over left behind: a killed job process leaves its container and its work folder.
	 */
	async sweep(): Promise<void> {
		for (const kind of [
			"takeout.survey",
			"takeout.import",
			"takeout.audit",
			"takeout.plan",
			"takeout.apply",
			"takeout.undo",
			"takeout.close",
		] as const)
			for (const job of this.d.jobs.list({ kind }))
				if (isFinal(job.state))
					await rm(join(this.d.jobs.dirOf(job.id), "work"), {
						recursive: true,
						force: true,
					});
		for (const c of await this.d.docker.containers({ all: true })) {
			if (c.labels[TAKEOUT_LABEL] !== "1") continue;
			const job = this.d.jobs.get(c.labels["dev.neo.job"] ?? "");
			if (job && !isFinal(job.state)) continue;
			if (c.state === "running" || c.state === "restarting")
				await this.d.docker.containerAction(c.id, "stop");
			await this.d.docker.containerAction(c.id, "remove");
		}
	}
}
