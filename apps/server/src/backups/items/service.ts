import {
	type AttentionItem,
	BACKUP_KIND_ORDER,
	type BackupDefaultsGroup,
	type BackupItemKind,
	type BackupItemState,
	type BackupItemView,
	type BackupKeep,
	type BackupRunView,
	type BackupsSummary,
	type BrowseInput,
	type BrowseResult,
	type ChangesInput,
	type ChangesView,
	type DownloadLinkInput,
	type DownloadLinkView,
	type FolderCreateInput,
	type GroupSchedule,
	GroupSchedule as GroupScheduleSchema,
	ICLOUD_ITEM_ID,
	type ItemConfig,
	type ItemDefaults,
	type ItemRunsInput,
	type ItemSchedule,
	type ItemSetNoteInput,
	itemTag,
	NeoError,
	type RestoreChainView,
	type RestorePointView,
	type RestoreRequest,
	type StorageView,
	stackItemId,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { OpenedDownload } from "../browse/service.js";
import { BackupNotes, type BackupNoteValue } from "../notes.js";
import { keptUntil } from "../retention.js";
import type { BackupScheduler, SubjectKind } from "../scheduler.js";
import { lastPlanned } from "../time.js";
import { itemsAttention } from "./attention.js";
import { GroupDefaults } from "./defaults.js";
import type { NeoDriver } from "./drivers/neo.js";
import { type DriverItem, type ItemKindDriver, KindRegistry } from "./kinds.js";
import type { ResticPort } from "./restic-port.js";
import { RunLedger } from "./runs.js";
import { ItemSpace, type SpaceTarget } from "./space-used.js";
import {
	countStates,
	deriveNextRun,
	deriveState,
	deriveStrip,
	stripStart,
} from "./state.js";
import { ItemStore } from "./store.js";

/** What the items API asks of the browse module (B4); the module is `backups/browse/service.ts`. */
export interface BrowseApi {
	browse(input: BrowseInput): Promise<BrowseResult>;
	downloadLink(
		session: string,
		input: DownloadLinkInput,
	): Promise<DownloadLinkView>;
	changes(input: ChangesInput): Promise<ChangesView>;
	openDownload(
		session: string,
		token: string,
		signal?: AbortSignal,
	): Promise<OpenedDownload>;
}

export type ItemEvent = {
	type: "run-finished" | "state-changed";
	itemId: string;
	state: BackupItemState;
	/** The run that finished (for `run-finished`); the newest run for `state-changed`, when there is one. */
	run: BackupRunView | null;
};

export interface ItemsDeps {
	db: Db;
	clock: () => number;
	/** The host's time zone: schedules, the strip and retention use it. */
	zone: () => string;
	jobs: Pick<JobService, "get" | "list" | "watch" | "activeParams">;
	/** The one repository (the Docker backups' service). Absent on a host without Docker backups. */
	restic?: ResticPort | undefined;
	onError?: (what: string, error: unknown) => void;
	/** How often the service looks for finished runs and changed states (events). Default 10 s. */
	pollMs?: number;
	/** Appends a line to a job's log (a failed measuring of the space used goes into the log of the run's job). */
	jobLog?: (jobId: string, line: string) => void;
}

/** How far back the runs of one item are read to find a backup by its note. */
const NOTE_RUNS = 5000;

/** How long the start-up fill waits before it asks again when the repository was not there yet. */
const FILL_RETRY_MS = 5 * 60 * 1000;

/** The kinds that are not scheduled through the generic path: machines and stacks keep their own `due` (they predate the layer). */
const OWN_SCHEDULING: ReadonlySet<BackupItemKind> = new Set([
	"machine",
	"stack",
]);

const groupOfKind = (kind: BackupItemKind): BackupDefaultsGroup =>
	kind === "machine"
		? "machines"
		: kind === "stack"
			? "stacks"
			: kind === "neo"
				? "neo"
				: "folders-servers";

/**
 * The items layer (B1): one list of everything that is backed up, whatever it is. Drivers (machines, stacks, neo, host folders,
 * later other servers) say what exists, what ran and what can be restored; this derives the state, the strip, the counts, the
 * attention and the schedule once, and is the one entry for running, restoring, deleting and verifying.
 */
export class ItemsService {
	readonly registry = new KindRegistry();
	readonly store: ItemStore;
	readonly ledger: RunLedger;
	readonly defaults: GroupDefaults;
	/** The notes of single backups and how long each stays. */
	readonly notes: BackupNotes;
	/** The space each item's kept backups use in the repository (measured after runs and deletes, and once at start). */
	readonly space: ItemSpace;
	private fillDue = false;
	private fillAt: number | null = null;
	/** neo's own item: milestone B2 attaches its backup here (`items.neo?.attach(hooks)`). */
	neo: NeoDriver | undefined;
	/** B4: browsing, downloads and "what changed" (`attachBrowse`); absent on a host without the repository. */
	browse: BrowseApi | undefined;
	/** B4: restore of single files picked in Browse. */
	files: { start(req: RestoreRequest): Promise<{ jobId: string }> } | undefined;
	private scheduler: BackupScheduler | undefined;
	private readonly unscheduled = new Map<BackupItemKind, () => void>();
	private readonly listeners = new Set<(event: ItemEvent) => void>();
	private timer: ReturnType<typeof setInterval> | undefined;
	/**
	 * Per item: the snapshot ids of its real restore points as last read, and when that read began. A run is `pruned` only when a
	 * list that was read after the run ended does not hold its snapshot; a read that failed leaves the entry as it was.
	 */
	private readonly seenPoints = new Map<
		string,
		{ ids: Set<string>; at: number }
	>();
	private readonly known = new Map<
		string,
		{ state: BackupItemState; running: boolean }
	>();
	private seenRuns = new Map<string, string>();
	private baselined = false;
	private queue: string[] = [];
	private chaining = false;
	/** Set by the server kinds (B6): the size of the local mirror of other servers, for the Storage view. */
	mirrorBytes?: () => Promise<number | null>;

	constructor(readonly deps: ItemsDeps) {
		this.store = new ItemStore(deps.db);
		this.ledger = new RunLedger(deps.db, deps.clock, deps.jobs);
		this.defaults = new GroupDefaults(deps.db, deps.clock);
		this.notes = new BackupNotes(deps.db);
		this.space = new ItemSpace({
			db: deps.db,
			clock: deps.clock,
			restic: deps.restic,
			resolve: (id) => this.spaceTarget(id),
			running: (id) => {
				try {
					return this.get(id).running;
				} catch {
					return false;
				}
			},
			log: deps.jobLog,
			onError: deps.onError,
		});
	}

	/** What the space measuring needs of one item: its snapshots' tag and where a run keeps its value; null: no such item. */
	private spaceTarget(id: string): SpaceTarget | null {
		let found: { driver: ItemKindDriver; item: DriverItem };
		try {
			found = this.driverOfItem(id);
		} catch {
			return null;
		}
		const { driver } = found;
		const tag = driver.spaceTag ? driver.spaceTag(id) : itemTag(id);
		if (tag === null) return null;
		return {
			tag,
			ready: driver.spaceReady
				? () => driver.spaceReady?.() as Promise<void>
				: undefined,
			setKept: (runId, bytes) =>
				driver.setRunKept
					? driver.setRunKept(runId, bytes)
					: this.ledger.setKept(runId, bytes),
		};
	}

	/**
	 * Once after start: the items that have backups but no measured value get one, one after the other in the background. When the
	 * repository is not there yet (its share is still mounting) it tries again later; items that failed to measure are not retried.
	 */
	private fillMissingSpace(): void {
		const now = this.deps.clock();
		if (
			!this.fillDue ||
			!this.deps.restic ||
			(this.fillAt !== null && now - this.fillAt < FILL_RETRY_MS)
		)
			return;
		this.fillAt = now;
		const restic = this.deps.restic;
		void restic
			.resticSetup()
			.then(() => {
				this.fillDue = false;
				const known = this.space.all();
				for (const v of this.list())
					if (v.newest && !v.running && !known.has(v.id))
						this.space.request(v.id, { fill: true });
			})
			.catch(() => {});
	}

	// ---- kinds ----

	/** Adds a kind (B2 neo's own backup, B6 other servers). Returns the function that removes it again. */
	registerKind(driver: ItemKindDriver): () => void {
		const undo = this.registry.register(driver);
		if (this.scheduler) this.scheduleKind(driver);
		return () => {
			undo();
			this.unscheduled.get(driver.kind)?.();
			this.unscheduled.delete(driver.kind);
		};
	}

	private drivers(): ItemKindDriver[] {
		return this.registry
			.all()
			.sort(
				(a, b) =>
					BACKUP_KIND_ORDER.indexOf(a.kind) - BACKUP_KIND_ORDER.indexOf(b.kind),
			);
	}

	private driverOfItem(id: string): {
		driver: ItemKindDriver;
		item: DriverItem;
	} {
		for (const driver of this.drivers()) {
			const item = driver.list().find((i) => i.id === id);
			if (item) return { driver, item };
		}
		throw new NeoError("NOT_FOUND", "No such backup item");
	}

	// ---- reading ----

	private plan(driver: ItemKindDriver, item: DriverItem) {
		const own = item.own;
		const base = own ?? this.defaults.get(groupOfKind(driver.kind));
		// an item that follows the items layer's own defaults also waits for the next planned time after they changed
		const followsOwn = !own && !OWN_SCHEDULING.has(driver.kind);
		const savedAt = followsOwn
			? Math.max(item.savedAt ?? 0, this.defaults.ownSavedAt())
			: item.savedAt;
		return { own, base, savedAt };
	}

	private decorate(runs: BackupRunView[]): BackupRunView[] {
		return runs.map((r) => {
			if (!r.snapshotId || r.result !== "succeeded") return r;
			const snapshotId = r.snapshotId;
			const seen = this.seenPoints.get(r.itemId);
			// no list was read since the run ended (it is newer than the last look): what is stored stands
			if (!seen || r.finishedAt === null || r.finishedAt >= seen.at) return r;
			const there = [...seen.ids].some(
				(p) => p.startsWith(snapshotId) || snapshotId.startsWith(p),
			);
			return r.pruned === !there ? r : { ...r, pruned: !there };
		});
	}

	/**
	 * The runs with the owner's note, the choice how long each stays and, where the schedule's rule does not decide it, until
	 * when. Notes that cannot be read are left out here; the clean-up then removes nothing.
	 */
	private annotate(runs: BackupRunView[]): BackupRunView[] {
		let values: Map<string, BackupNoteValue>;
		let since: number;
		try {
			values = this.notes.all();
			since = this.notes.since();
		} catch (error) {
			this.deps.onError?.("the notes of backups could not be read", error);
			return runs;
		}
		const zone = this.deps.zone();
		const now = this.deps.clock();
		const rules = new Map<string, ItemSchedule["retention"] | null>();
		const unreached = new Map<string, Set<string>>();
		const reached = (run: BackupRunView): boolean => {
			let out = unreached.get(run.itemId);
			if (out === undefined) {
				try {
					const { driver } = this.driverOfItem(run.itemId);
					out = driver.outOfReach?.(run.itemId) ?? new Set();
				} catch {
					out = new Set();
				}
				unreached.set(run.itemId, out);
			}
			return !out.has(run.id);
		};
		const retentionOf = (itemId: string) => {
			let rule = rules.get(itemId);
			if (rule === undefined) {
				try {
					const { driver, item } = this.driverOfItem(itemId);
					rule = this.plan(driver, item).base.retention;
				} catch {
					rule = null;
				}
				rules.set(itemId, rule);
			}
			return rule;
		};
		return runs.map((run) => {
			// the iCloud archive has no single backups; a restore is not a backup; one that is gone has no note
			if (run.kind !== "backup" || run.itemId === ICLOUD_ITEM_ID || run.pruned)
				return run;
			const value = values.get(run.id);
			const stays = !reached(run);
			const labelled = stays ? { ...run, stays } : run;
			const noted = value?.note ? { ...labelled, note: value.note } : labelled;
			// a backup that failed, is still running or is gone cannot be kept
			if (run.result !== "succeeded") return noted;
			const keep = value?.keep ?? "auto";
			const chosen = keep === "auto" ? noted : { ...noted, keep };
			// only a few rows have a time of their own: the rule is looked up for those
			if (keep === "auto" && run.trigger !== "manual") return chosen;
			const retention = retentionOf(run.itemId);
			if (!retention) return chosen;
			const until = keptUntil(
				{ at: run.startedAt, trigger: run.trigger, keep },
				retention,
				zone,
			);
			// one from before this rule may stay longer than its time: no promise of a day is made for it
			if (
				until === null ||
				(keep === "auto" && run.startedAt < since && until !== "forever")
			)
				return chosen;
			// no clean-up gets there: no time is named
			if (until !== "forever" && stays) return chosen;
			return { ...chosen, keptUntil: until };
		});
	}

	/** `decorate` (pruned) and `annotate` (note and time to stay): what every list of runs says. */
	private marked(runs: BackupRunView[]): BackupRunView[] {
		return this.annotate(this.decorate(runs));
	}

	private viewOf(
		driver: ItemKindDriver,
		item: DriverItem,
		now: number,
		spaces: Map<string, { bytes: number; at: number }>,
	): BackupItemView {
		const space = spaces.get(item.id);
		const zone = this.deps.zone();
		const { own, base, savedAt } = this.plan(driver, item);
		// state, strip and newest need no notes: `list` stays cheap
		const recent = this.decorate(
			driver.runs({
				itemId: item.id,
				kinds: ["backup"],
				since: stripStart(now, zone),
				limit: 500,
			}),
		);
		const successes = this.decorate(
			driver.runs({
				itemId: item.id,
				kinds: ["backup"],
				results: ["succeeded"],
				limit: 20,
			}),
		);
		const input = {
			now,
			zone,
			enabled: item.enabled,
			plan: { at: base.at, days: base.days },
			planSavedAt: savedAt,
			runs: recent.map((r) => ({ startedAt: r.startedAt, result: r.result })),
			everSucceeded: successes.length > 0,
			incomplete: (item.missing?.length ?? 0) > 0,
			signIn: item.signInNeeded ?? false,
		};
		const { state, running } = deriveState(input);
		// the newest backup that can still be restored from (a pruned one has no data)
		const newest = successes.find((r) => !r.pruned) ?? null;
		return {
			id: item.id,
			kind: driver.kind,
			name: item.name,
			group: item.group,
			state,
			running,
			enabled: item.enabled,
			schedule: {
				mode: own ? "own" : "defaults",
				at: base.at,
				days: base.days,
				retention: base.retention,
			},
			nextRunAt: deriveNextRun({
				now,
				zone,
				// paused until the sign-in: no next time is promised
				enabled: item.enabled && !item.signInNeeded,
				plan: input.plan,
			}),
			newest: newest
				? {
						at: newest.startedAt,
						bytes: newest.bytes,
						addedBytes: newest.addedBytes,
					}
				: null,
			repoBytes: space?.bytes ?? item.repoBytes ?? null,
			repoBytesAt: space?.at ?? null,
			strip: deriveStrip(input),
			links: item.links ?? {},
			...(item.target !== undefined ? { target: item.target } : {}),
			...(state === "incomplete" && item.missing?.length
				? { missing: item.missing }
				: {}),
			...(state === "incomplete" && item.missingGone?.length
				? { missingGone: item.missingGone }
				: {}),
		};
	}

	/** Every item, in the order of the lists: neo's kind order, then by name. Counts, dots and strips all come from here. */
	list(): BackupItemView[] {
		const now = this.deps.clock();
		const out: BackupItemView[] = [];
		const spaces = this.space.all();
		for (const driver of this.drivers()) {
			const items = driver
				.list()
				.sort(
					(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
				);
			for (const item of items)
				out.push(this.viewOf(driver, item, now, spaces));
		}
		return out;
	}

	get(id: string): BackupItemView {
		const { driver, item } = this.driverOfItem(id);
		return this.viewOf(driver, item, this.deps.clock(), this.space.all());
	}

	async summary(
		opts: { waitForRepository?: boolean } = {},
	): Promise<BackupsSummary> {
		const items = this.list();
		const counts = countStates(items.map((i) => i.state));
		const next = items
			.filter((i) => i.nextRunAt !== null)
			.map((i) => i.nextRunAt as number)
			.sort((a, b) => a - b)[0];
		const lastRuns = (results: ("failed" | "interrupted" | "succeeded")[]) =>
			this.runs({ kinds: ["backup"], results, limit: 1 })[0];
		const failure = lastRuns(["failed", "interrupted"]);
		const success = lastRuns(["succeeded"]);
		const nameOf = (id: string) => items.find((i) => i.id === id)?.name ?? id;
		let repository: BackupsSummary["repository"] = {
			state: "no-share",
			share: null,
			folder: null,
			bytes: null,
			snapshots: null,
			lastCheckAt: null,
			lastCheckOk: null,
		};
		if (this.deps.restic) {
			try {
				const f = await this.deps.restic.facts(
					opts.waitForRepository ? { wait: true } : {},
				);
				repository = {
					state: f.state,
					share: f.share,
					folder: f.folder,
					bytes: f.bytes,
					snapshots: f.snapshots,
					lastCheckAt: f.lastCheckAt,
					lastCheckOk: f.lastCheckOk,
				};
			} catch {
				repository = { ...repository, state: "unreachable" };
			}
		}
		return {
			counts,
			running: items.filter((i) => i.running).length,
			nextRun:
				next === undefined
					? null
					: {
							at: next,
							itemCount: items.filter((i) => i.nextRunAt === next).length,
						},
			repository,
			lastFailure: failure
				? {
						itemId: failure.itemId,
						name: nameOf(failure.itemId),
						at: failure.startedAt,
						error: failure.error,
					}
				: null,
			lastSuccess: success
				? {
						itemId: success.itemId,
						name: nameOf(success.itemId),
						at: success.startedAt,
						bytes: success.bytes,
					}
				: null,
		};
	}

	/** Runs of one item or of all, newest first; `before` pages backwards. */
	runs(input: ItemRunsInput): BackupRunView[] {
		const query = {
			...(input.kinds ? { kinds: input.kinds } : {}),
			...(input.results ? { results: input.results } : {}),
			...(input.before !== undefined ? { before: input.before } : {}),
			limit: input.limit ?? 50,
		};
		if (input.itemId) {
			const { driver } = this.driverOfItem(input.itemId);
			const page = { ...query, itemId: input.itemId };
			const runs = this.marked(driver.runs(page));
			const last = runs.at(-1);
			if (input.before !== undefined || !last || runs.length < query.limit)
				return runs;
			// a backup the owner noted or keeps stays listed when it is older than the newest page
			const older = this.marked(
				driver.runs({ ...page, before: last.startedAt, limit: NOTE_RUNS }),
			).filter((r) => r.note !== undefined || r.keep !== undefined);
			return [...runs, ...older];
		}
		const all = this.drivers().flatMap((driver) => driver.runs(query));
		return this.marked(
			all
				.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))
				.slice(0, query.limit),
		);
	}

	async points(
		id: string,
		opts?: { forSheet?: boolean },
	): Promise<RestorePointView[]> {
		const { driver } = this.driverOfItem(id);
		// when the read begins: a backup that ends after this is not in the list and must not be called pruned for it
		const readAt = this.deps.clock();
		// a list that cannot be read throws here and changes nothing
		const points = await driver.points(id, opts);
		const ids = new Set(
			points.flatMap((p) => (p.snapshotId ? [p.snapshotId] : [])),
		);
		this.seenPoints.set(id, { ids, at: readAt });
		// the rows of the kinds that keep their own runs remember a pruned snapshot (and forget a mark a good list contradicts)
		if (driver.kind === "host-folders" || driver.kind === "neo")
			this.ledger.markPruned(id, ids, readAt);
		return this.pointsWithNotes(driver, id, points);
	}

	/** The restore points with the note of the run that made each. */
	private pointsWithNotes(
		driver: ItemKindDriver,
		itemId: string,
		points: RestorePointView[],
	): RestorePointView[] {
		// every run, not only the newest: a kept backup can be old
		const noted = this.annotate(
			driver.runs({ itemId, kinds: ["backup"], limit: NOTE_RUNS }),
		).filter((run) => run.note !== undefined);
		if (noted.length === 0) return points;
		return points.map((point) => {
			const run = noted.find(
				(r) =>
					r.id === point.pointId ||
					(r.snapshotId !== null &&
						(r.snapshotId === point.pointId ||
							r.snapshotId === point.snapshotId)),
			);
			return run?.note ? { ...point, note: run.note } : point;
		});
	}

	async getConfig(id: string): Promise<ItemConfig> {
		const { driver } = this.driverOfItem(id);
		return driver.getConfig(id);
	}

	// ---- doing ----

	/** "Back up now": `note` and `keep` belong to the backup this starts. */
	async runNow(
		id: string,
		opts: { note?: string | undefined; keep?: BackupKeep | undefined } = {},
	): Promise<{ jobId: string; noteSaved?: false }> {
		const { driver } = this.driverOfItem(id);
		const started = await driver.start(id, "manual");
		let lost = false;
		if (opts.note?.trim() || (opts.keep && opts.keep !== "auto"))
			try {
				const run = driver
					.runs({ itemId: id, kinds: ["backup"], limit: 10 })
					.find((r) => r.jobId === started.jobId);
				lost = !run && driver.kind !== "icloud";
				if (run && driver.kind !== "icloud")
					this.notes.set(
						run.id,
						id,
						{ note: opts.note ?? null, keep: opts.keep ?? "auto" },
						this.deps.clock(),
					);
			} catch (error) {
				// the backup runs: it must not be reported as not started
				this.deps.onError?.("the note of a new backup was not saved", error);
				lost = true;
			}
		this.poll();
		return lost ? { ...started, noteSaved: false } : started;
	}

	/**
	 * Back up everything that is switched on, one after the other in the scheduler's order (never two at once): the first starts
	 * now, the rest follow as each ends. Returns how many items it will back up.
	 */
	async runAll(
		opts: { skip?: readonly BackupItemKind[] } = {},
	): Promise<{ started: number; queued: number }> {
		if (this.chaining) return { started: 0, queued: this.queue.length };
		// taken before the first await below: a second press during the starts of detached kinds must find it taken
		this.chaining = true;
		this.queue = [];
		let targets: BackupItemView[];
		try {
			targets = this.list().filter(
				(i) =>
					i.enabled &&
					!i.running &&
					!opts.skip?.includes(i.kind) &&
					this.registry.get(i.kind)?.canRun?.(i.id) !== false,
			);
		} catch (error) {
			this.chaining = false;
			throw error;
		}
		// A detached kind (a copy that takes days) neither waits for the chain nor holds it up, and nobody is at its page to
		// answer a question.
		let detached = 0;
		const chained: string[] = [];
		for (const i of targets) {
			const driver = this.registry.get(i.kind);
			if (!driver?.detached) {
				chained.push(i.id);
				continue;
			}
			try {
				await driver.start(i.id, "manual", { interactive: false });
				detached += 1;
			} catch (error) {
				this.deps.onError?.("a backup of the run-all could not start", error);
			}
		}
		this.queue = chained;
		const total = this.queue.length;
		await this.advance();
		this.poll();
		return {
			started: Math.min(1, total) + detached,
			queued: Math.max(0, total - 1),
		};
	}

	private async advance(): Promise<void> {
		while (this.queue.length > 0) {
			const id = this.queue.shift() as string;
			try {
				const { driver } = this.driverOfItem(id);
				const { jobId } = await driver.start(id, "manual");
				const unwatch = this.deps.jobs.watch(jobId, (view) => {
					if (!isFinal(view.state)) return;
					queueMicrotask(() => unwatch());
					void this.advance();
				});
				this.poll();
				return;
			} catch (error) {
				// one that cannot start (busy, share away) does not stop the rest
				this.deps.onError?.("a backup of the run-all could not start", error);
			}
		}
		this.chaining = false;
	}

	/**
	 * Sets the backup switch of a stack by its id, also while the stack is made but not deployed yet. Such a stack is no item (the
	 * list holds deployed stacks only), so `setEnabled` finds nothing for it; the App Store sets the switch before the first deploy.
	 * The switch is the stack's overlay row, which the item shows from the deploy on.
	 */
	async setStackEnabled(stackId: string, enabled: boolean): Promise<void> {
		const driver = this.registry.get("stack");
		if (!driver?.setEnabled)
			throw new NeoError("UNAVAILABLE", "Backups of stacks are not available");
		await driver.setEnabled(stackItemId(stackId), enabled);
		this.poll();
	}

	async setEnabled(id: string, enabled: boolean): Promise<BackupItemView> {
		const { driver, item } = this.driverOfItem(id);
		if (driver.setEnabled) await driver.setEnabled(id, enabled);
		else {
			if (enabled && this.deps.restic && !this.deps.restic.configured())
				throw new NeoError(
					"INVALID",
					"Set up the backup repository first (Backups › Storage)",
				);
			this.store.update(id, { enabled }, this.deps.clock());
		}
		void item;
		this.poll();
		return this.get(id);
	}

	async setSchedule(
		id: string,
		schedule: ItemSchedule | null,
	): Promise<BackupItemView> {
		const { driver } = this.driverOfItem(id);
		const own: GroupSchedule | null =
			schedule === null || schedule.mode === "defaults"
				? null
				: GroupScheduleSchema.parse({
						at: schedule.at,
						days: schedule.days,
						retention: schedule.retention,
					});
		if (driver.setSchedule) await driver.setSchedule(id, own);
		else this.store.update(id, { schedule: own }, this.deps.clock());
		return this.get(id);
	}

	async setConfig(id: string, config: ItemConfig): Promise<ItemConfig> {
		const { driver } = this.driverOfItem(id);
		if (config.kind !== driver.kind)
			throw new NeoError(
				"INVALID",
				`That is the configuration of another kind of item, not of ${driver.kind}`,
			);
		const parsed = driver.config.safeParse(config);
		if (!parsed.success)
			throw new NeoError("INVALID", "That configuration is not valid");
		await driver.setConfig(id, parsed.data);
		return driver.getConfig(id);
	}

	/**
	 * One entry for every kind. Whatever replaces data in place (a folder, a stack, a machine over itself) needs `confirm` to equal
	 * the item's full name: checked here, whatever the kind's driver checks as well.
	 */
	async restore(
		req: RestoreRequest,
	): Promise<{ jobId: string; chain?: string }> {
		const { driver, item } = this.driverOfItem(req.itemId);
		const inPlace =
			req.where === "in-place" ||
			(typeof req.where === "object" && req.where.vm === "over");
		// loading a dump replaces a database, not the item: what is typed is the database's service
		const asked = req.what.kind === "dump" ? req.what.service : item.name;
		if (inPlace && req.confirm !== asked)
			throw new NeoError(
				"INVALID",
				req.what.kind === "dump"
					? `Type the name of the service, ${asked}, to load the dump into its database`
					: "Type the name of the item to restore over the current content",
			);
		// single files picked in Browse (B4): one plan for the kinds that have files, whatever their driver says; the kinds of other
		// servers (B6) read their own mirror layout and restore picked paths themselves
		const ownPaths =
			driver.kind === "server-folders" ||
			driver.kind === "server-project" ||
			driver.kind === "server-container";
		if (req.what.kind === "paths" && !ownPaths) {
			if (!this.files)
				throw new NeoError(
					"UNAVAILABLE",
					"Restoring single files is not available on this host",
				);
			if (driver.kind === "machine")
				throw new NeoError(
					"INVALID",
					"A machine is restored whole; single files are not in its backups",
				);
			const started = await this.files.start(req);
			this.poll();
			return started;
		}
		const started = await driver.restore(req);
		this.poll();
		return started;
	}

	/** The progress of a restore that runs as a chain of jobs (a whole stack): done only when its last part is. */
	restoreChain(chain: string): RestoreChainView {
		for (const driver of this.registry.all()) {
			const view = driver.restoreChain?.(chain);
			if (view) return view;
		}
		throw new NeoError("NOT_FOUND", "No such restore");
	}

	/** Adds, changes or removes the note of one backup and how long it stays. Nothing is removed at this moment. */
	setNote(input: ItemSetNoteInput): void {
		// the restore in place replaces the database this would be written into (a restore as a copy replaces nothing)
		const replacing = this.deps.jobs
			.activeParams("neo.restore")
			.some((j) => (j.params as { target?: string }).target === "in-place");
		if (replacing)
			throw new NeoError(
				"CONFLICT",
				"neod is being restored: set this afterwards",
			);
		const { driver } = this.driverOfItem(input.id);
		if (driver.kind === "icloud")
			throw new NeoError("INVALID", "The iCloud archive has no single backups");
		const run = this.marked(
			driver.runs({ itemId: input.id, kinds: ["backup"], limit: NOTE_RUNS }),
		).find((r) => r.id === input.runId);
		if (!run)
			throw new NeoError("NOT_FOUND", "That backup is not part of this item");
		if (run.result !== "succeeded" || run.pruned)
			throw new NeoError(
				"INVALID",
				"A backup that failed or is gone cannot be kept",
			);
		if (driver.isBeingRemoved?.(run.id))
			throw new NeoError(
				"CONFLICT",
				"The clean-up is removing this backup right now",
			);
		this.notes.set(
			run.id,
			input.id,
			{ note: input.note, keep: input.keep },
			this.deps.clock(),
		);
	}

	async deletePoint(id: string, pointId: string): Promise<void> {
		const { driver } = this.driverOfItem(id);
		await driver.deletePoint(id, pointId);
		this.seenPoints.delete(id);
		// the kept backups changed: the space they use is measured again
		this.space.request(id);
		this.poll();
	}

	async verify(id: string, pointId?: string): Promise<{ jobId: string }> {
		const { driver } = this.driverOfItem(id);
		return driver.verify(id, pointId);
	}

	// ---- defaults, folders, storage ----

	defaultsAll(): ItemDefaults {
		return this.defaults.all();
	}

	setDefaults(
		group: BackupDefaultsGroup,
		schedule: GroupSchedule,
	): ItemDefaults {
		this.defaults.set(group, schedule);
		return this.defaults.all();
	}

	private folders() {
		const driver = this.registry.get("host-folders") as
			| (ItemKindDriver & {
					create?: (name: string, config: never) => Promise<string>;
					remove?: (id: string, confirm: string) => Promise<void>;
			  })
			| undefined;
		if (!driver?.create || !driver.remove)
			throw new NeoError(
				"UNAVAILABLE",
				"Folders of this host cannot be backed up here",
			);
		return driver as Required<Pick<typeof driver, "create" | "remove">>;
	}

	async createFolders(input: FolderCreateInput): Promise<BackupItemView> {
		const driver = this.folders();
		if (input.config.kind !== "host-folders")
			throw new NeoError(
				"INVALID",
				"That is not the configuration of host folders",
			);
		const { kind: _kind, ...config } = input.config;
		const id = await driver.create(input.name, config as never);
		return this.get(id);
	}

	async removeFolders(id: string, confirm: string): Promise<void> {
		const { driver } = this.driverOfItem(id);
		if (driver.kind !== "host-folders")
			throw new NeoError("INVALID", "That is not an item of host folders");
		await this.folders().remove(id, confirm);
		this.known.delete(id);
		this.space.remove(id);
	}

	/** Deletes an item of a server that was removed (its name typed): its backups are forgotten, its copy and its row go. */
	async removeServerItem(id: string, confirm: string): Promise<void> {
		const { driver } = this.driverOfItem(id);
		const remove = (
			driver as ItemKindDriver & {
				remove?: (id: string, confirm: string) => Promise<void>;
			}
		).remove;
		if (
			(driver.kind !== "server-folders" &&
				driver.kind !== "server-project" &&
				driver.kind !== "server-container") ||
			!remove
		)
			throw new NeoError("INVALID", "That is not an item of another server");
		await remove.call(driver, id, confirm);
		this.known.delete(id);
		this.seenPoints.delete(id);
		this.space.remove(id);
	}

	async storage(): Promise<StorageView> {
		const summary = await this.summary({ waitForRepository: true });
		const facts = this.deps.restic
			? await this.deps.restic.facts().catch(() => null)
			: null;
		const all = this.defaults.all();
		return {
			repository: summary.repository,
			passwordSet: facts?.passwordSet ?? false,
			encrypted: true,
			space: facts?.space ?? null,
			...(this.mirrorBytes
				? { mirrorBytes: await this.mirrorBytes().catch(() => null) }
				: {}),
			retention: {
				machines: all.machines.retention,
				stacks: all.stacks.retention,
				neo: all.neo.retention,
				"folders-servers": all["folders-servers"].retention,
			},
		};
	}

	// ---- attention ----

	attention(): AttentionItem[] {
		const items = this.list();
		const errorOf = (id: string): string | null => {
			const { driver } = this.driverOfItem(id);
			return (
				driver
					.runs({ itemId: id, kinds: ["backup"], limit: 5 })
					.find((r) => r.result !== "running")?.error ?? null
			);
		};
		const warningsOf = (id: string): number => {
			const { driver } = this.driverOfItem(id);
			const last = driver
				.runs({ itemId: id, kinds: ["backup"], limit: 5 })
				.find((r) => r.result !== "running");
			return last?.result === "succeeded" ? (last.warnings ?? 0) : 0;
		};
		return itemsAttention({
			items,
			errorOf,
			warningsOf,
			repositoryConfigured: this.deps.restic?.configured() ?? false,
		});
	}

	// ---- scheduling (kinds that do not bring their own `due`) ----

	/** Registers the generic scheduling of every kind but machines and stacks, now and for kinds that come later. */
	attachScheduler(scheduler: BackupScheduler): void {
		this.scheduler = scheduler;
		for (const driver of this.registry.all()) this.scheduleKind(driver);
	}

	private scheduleKind(driver: ItemKindDriver): void {
		if (!this.scheduler || OWN_SCHEDULING.has(driver.kind)) return;
		const kind = driver.kind as
			| "neo"
			| "host-folders"
			| "server-folders"
			| "server-project"
			| "server-container";
		const impl: SubjectKind = {
			detached: driver.detached ?? false,
			due: async (now) => {
				this.ledger.settle();
				const out: { kind: typeof kind; itemId: string }[] = [];
				for (const item of driver.list()) {
					if (!item.enabled || driver.canRun?.(item.id) === false) continue;
					const { base, savedAt } = this.plan(driver, item);
					const planned = lastPlanned(
						now,
						base.at,
						base.days,
						this.deps.zone(),
					);
					if (planned === null) continue;
					const last = driver.runs({
						itemId: item.id,
						kinds: ["backup"],
						limit: 1,
					})[0];
					if (last?.result === "running") continue;
					// a schedule saved after its time waits for the next one; a failed run counts as the run for that time
					if (planned > Math.max(savedAt ?? 0, last?.startedAt ?? 0))
						out.push({ kind, itemId: item.id });
				}
				return out;
			},
			start: async (subject) => {
				if (subject.kind === "machine" || subject.kind === "stack")
					throw new NeoError("INVALID", "Not an item of this kind");
				return (await driver.start(subject.itemId, "scheduled")).jobId;
			},
			failed: (subject, error) => {
				if (subject.kind === "machine" || subject.kind === "stack") return;
				driver.startFailed?.(subject.itemId, error);
			},
		};
		this.unscheduled.set(
			driver.kind,
			this.scheduler.registerSubjectKind(kind, impl),
		);
	}

	// ---- events ----

	/** `run-finished` when a run ends (or fails to start), `state-changed` when an item's state or running flag changes. */
	onEvent(listener: (event: ItemEvent) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	/** Looks for ended runs and changed states and tells the listeners. The first call only takes note of how things are. */
	poll(): void {
		let views: BackupItemView[];
		try {
			this.ledger.settle();
			views = this.list();
		} catch (error) {
			this.deps.onError?.("backup items could not be read", error);
			return;
		}
		const events: ItemEvent[] = [];
		const nextSeen = new Map<string, string>();
		for (const v of views) {
			const driver = this.registry.get(v.kind);
			const runs =
				driver?.runs({ itemId: v.id, kinds: ["backup"], limit: 5 }) ?? [];
			for (const run of runs) {
				nextSeen.set(run.id, run.result);
				const before = this.seenRuns.get(run.id);
				if (
					this.baselined &&
					before !== run.result &&
					run.result !== "running" &&
					(before === "running" || before === undefined)
				)
					events.push({
						type: "run-finished",
						itemId: v.id,
						state: v.state,
						run,
					});
			}
			const prev = this.known.get(v.id);
			if (
				this.baselined &&
				prev &&
				(prev.state !== v.state || prev.running !== v.running)
			)
				events.push({
					type: "state-changed",
					itemId: v.id,
					state: v.state,
					run: runs[0] ?? null,
				});
			this.known.set(v.id, { state: v.state, running: v.running });
		}
		for (const id of this.known.keys())
			if (!views.some((v) => v.id === id)) this.known.delete(id);
		this.seenRuns = nextSeen;
		this.baselined = true;
		// a backup that succeeded (its retention has run in its job): the item's kept backups are measured
		for (const event of events)
			if (
				event.type === "run-finished" &&
				event.run?.kind === "backup" &&
				event.run.result === "succeeded"
			)
				this.space.request(event.itemId, {
					run: { id: event.run.id, jobId: event.run.jobId },
				});
		this.fillMissingSpace();
		for (const event of events)
			for (const listener of this.listeners)
				try {
					listener(event);
				} catch (error) {
					this.deps.onError?.("a backup event listener failed", error);
				}
	}

	start(): void {
		if (this.timer) return;
		this.fillDue = true;
		this.poll();
		this.timer = setInterval(() => this.poll(), this.deps.pollMs ?? 10_000);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
