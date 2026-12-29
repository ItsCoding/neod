import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type ComposeModel,
	type ComposeProject,
	type ContainerRecord,
	type DockerDriver,
	type DockerEvent,
	isWallError,
	withProjectEnv,
} from "@neo/host";
import {
	type ApprovalInput,
	type BoxId,
	type ComposeCheck,
	ComposeFileName,
	type ComposeGetResult,
	type ComposeIssue,
	type ComposeSaveInput,
	type ComposeService,
	type ComposeValidateInput,
	type Container,
	type CreateStackInput,
	type DeleteStackInput,
	type DeployedView,
	type DeployInput,
	type Deployment,
	type DeployResultView,
	type DetachGitInput,
	type DetachGitResult,
	type EnvVarInput,
	type FilesDiff,
	type FilesDiffInput,
	type FilesRestorePlan,
	type FilesRestorePlanInput,
	type FilesStatus,
	hideUserinfo,
	mapRiskValue,
	NeoError,
	ONESHOT_LABEL,
	type PathEntry,
	type Revision,
	type RollbackInput,
	type Stack,
	type StackActionInput,
	type StackDataPlace,
	type StackDetail,
	type StackIconRef,
	type StackName,
	type StackOp,
	type StackSettingsInput,
	type StackSource,
	type StackState,
	type StacksEvent,
} from "@neo/shared";
import { writeSeeds } from "../catalog/seeds.js";
import type { Db } from "../db/open.js";
import { ValueRedactor } from "../jobs/redact.js";
import type { JobService } from "../jobs/service.js";
import { newJobId } from "../jobs/service.js";
import { OpQueue } from "../ops/queue.js";
import { defaultLabel } from "../publishing/routes.js";
import type { SecretStore } from "../secrets/store.js";
import {
	frozenModel,
	modelKeys,
	notAllowed,
	revisionModel,
} from "./allowed.js";
import {
	type AnalyzeContext,
	analyzeCompose,
	externalInventory,
	variablesOf,
} from "./analyze.js";
import {
	firstSilent,
	mustAnswer,
	noAnswer,
	silentForBuild,
	UNREAD_COMPOSE,
} from "./answers.js";
import { recoverApplyState } from "./apply-journal.js";
import {
	type BoxRefusal,
	boxRefusalText,
	boxStackRules,
	boxWrittenRules,
} from "./box-rules.js";
import {
	BOX_TEXT,
	boxOf,
	isElsewhere,
	onlineBox,
	REMOVED_BOX,
	type StackBoxes,
} from "./boxes.js";
import { busyText } from "./busy.js";
import {
	readTextOrNull,
	sha256Hex,
	writeComposeFile,
	writeFileAtomic,
} from "./compose-file.js";
import { rawRefIssues, variableRefIssues } from "./compose-refs.js";
import { type AutoTrigger, type DeployedHook, Deployer } from "./deploy.js";
import { StackEnv } from "./env.js";
import { writeEnvFile } from "./envfile.js";
import { protectedPaths } from "./files-protect.js";
import { StackFiles } from "./files-snapshot.js";
import { deployedFootprints } from "./footprint.js";
import { listDeployments, pruneDeployments } from "./history.js";
import type { HomeBinds, HomeReport } from "./home-binds.js";
import {
	composeProjectOf,
	ownsProjectDir,
	type StackLayout,
	type StackRoots,
	stackLayout,
} from "./layout.js";
import { seedMockStacks, stopSeededStoppedStacks } from "./mock-seed.js";
import { NAS_TOKEN, panelMountsOf } from "./mounts.js";
import {
	browsePaths,
	checkDirectoryReal,
	checkDirectorySource,
	DIRECTORY_ROOTS,
} from "./paths.js";
import {
	DEFAULT_POLICY,
	type Footprint,
	homeRefsOf,
	inStackFolder,
	namedByModel,
	type PanelMount,
	type Policy,
	type RiskFlag,
	riskKey,
} from "./risk.js";
import {
	borrowedBy,
	NOT_BACK,
	SAVED_GONE,
	undoRollback,
	withNotBack,
} from "./rollback-files.js";
import { type Seal, serverSeal } from "./seal.js";
import {
	composeReads,
	MAX_YAML,
	readStackFile,
	readsProblem,
	StackFileRefused,
	stackReader,
} from "./stack-file.js";
import {
	depKey,
	type NotReady,
	type StackStorageDep,
	type StorageGates,
} from "./storage-gate.js";
import {
	type RevisionRow,
	type StackPatch,
	type StackRow,
	StackStore,
} from "./store.js";

/** The shares of 2c's `StorageService` that Docker may use (purpose `docker`). */
export interface NasShares {
	list(): Promise<
		{ name: string; path: string; mounted: boolean; readOnly?: boolean }[]
	>;
}

export interface StackServiceOptions {
	/** The other boxes. Absent: every stack is on this server. */
	boxes?: StackBoxes;
	db: Db;
	docker: DockerDriver;
	jobs: JobService;
	secrets: SecretStore;
	roots: StackRoots;
	/** The address plan and projects root the compose policy judges by (default: the D6 values). */
	policy?: Policy;
	/** Looks at the paths of a stack in the login user's home folder through the file helper (the job cannot see /home). */
	homeBinds?: HomeBinds;
	clock: () => number;
	/** 2c `AppServices.storage`; without it no share is listed and every `/mnt/neo/...` bind is a `nas-path` error. */
	storage?: NasShares;
	mode: "mock" | "real";
	/** Insert the dummy's five stacks when the table is empty (`NEO_HOST=mock`). */
	seedMock?: boolean;
	/** Where `validate` makes its private project folders (default: the OS temp directory). */
	tmpDir?: string;
	/** Directory sources must be below one of these (default `/srv`, `/mnt`, `/opt/stacks`). */
	directoryRoots?: readonly string[];
	onError?: (error: unknown) => void;
	/** The stack files' snapshots (default: the repositories under `roots.state`). */
	files?: StackFiles;
	/** How long a put-back waits for Docker, and when it is first tried again (default 15 s and 30 s). */
	dockerWaitMs?: number;
	rollbackRetryMs?: number;
}

/** What the NAS storage of 3.18 gives the stack engine (set with `attachNas`, because the watch needs the engine too). */
export interface NasHooks {
	gates: StorageGates;
	/** What the stack waits for on `gates`. */
	/** What the running stack depends on. */
	depsOf(row: StackRow): Promise<StackStorageDep[]>;
	/** What a deploy of this compose text would depend on. */
	nextDepsOf(
		row: StackRow,
		next: { composeText: string | null; env: Record<string, string> },
	): Promise<StackStorageDep[]>;
	/** A start or deploy was refused: the owner wants the stack running, it waits for the storage. */
	refused(row: StackRow, bad: NotReady): void;
	/** It is to run as soon as its storage is there. */
	wanted(row: StackRow): void;
	/** The owner stopped the stack: forget that it wants it running. */
	stopped(row: StackRow): void;
	/** Wanted, not running, and a dependency is not ready: the kind of storage it waits for, or null. */
	waiting(row: StackRow): StackStorageDep["kind"] | null;
}

/** What a running job says about a stack. */
export interface BusyOp {
	op: StackOp;
	jobId: string | null;
	since: number;
}

const WINDOW_MS = 10 * 60_000;
/** A box's numbers are asked for again after this long. */
const SAMPLE_MS = 5_000;

/** A container of another box: which one, and whether what is known of it is old. */
type FarContainer = ContainerRecord & {
	box: BoxId;
	offline: boolean;
	seenAt: number | null;
};

/** Restarts of each container over the last 10 minutes, from the counts Docker reports at each look. */
class RestartTracker {
	private readonly samples = new Map<string, { at: number; count: number }[]>();

	observe(containers: ContainerRecord[], now: number): Map<string, number> {
		const out = new Map<string, number>();
		const live = new Set(containers.map((c) => c.id));
		for (const id of [...this.samples.keys()])
			if (!live.has(id)) this.samples.delete(id);
		for (const c of containers) {
			const list = (this.samples.get(c.id) ?? []).filter(
				(s) => now - s.at <= WINDOW_MS,
			);
			const last = list.at(-1);
			if (!last || last.count !== c.restartCount)
				list.push({ at: now, count: c.restartCount });
			this.samples.set(c.id, list);
			const first = list[0];
			out.set(c.id, first ? Math.max(0, c.restartCount - first.count) : 0);
		}
		return out;
	}
}

/** A one-shot that ended well: its work is done, it is not a part of the stack that is down. */
export function finishedOneShot(c: ContainerRecord): boolean {
	return (
		c.labels[ONESHOT_LABEL] !== undefined &&
		c.state === "exited" &&
		c.exitCode === 0
	);
}

/** The state of a stack from its containers (or from the job that is working on it). */
export function deriveState(
	containers: { state: string; restarts10m: number }[],
	busy: StackOp | null,
): StackState {
	if (busy) {
		if (
			busy === "down" ||
			busy === "stop" ||
			busy === "delete" ||
			busy === "pause"
		)
			return "stopping";
		if (
			busy === "up" ||
			busy === "start" ||
			busy === "restart" ||
			busy === "unpause"
		)
			return "starting";
		if (busy === "deploy" || busy === "rollback" || busy === "pull")
			return "updating";
	}
	if (containers.length === 0) return "stopped";
	if (containers.some((c) => c.state === "restarting" || c.restarts10m >= 3))
		return "crashloop";
	const up = containers.filter((c) => c.state === "running").length;
	if (up === containers.length) return "running";
	if (up === 0) return "stopped";
	return "partial";
}

// A backup or restore of a stack (4.4) counts as work on the project: a deploy, an action or a delete waits for it.
const PROJECT_KINDS = [
	"stack.deploy",
	"stack.action",
	"stack.delete",
	"volume.backup",
	"volume.restore",
	"dump.restore",
	// B4: restored files replace live data in place (with the stack stopped): nothing else may touch the stack meanwhile
	"files.restore",
	"stack.data-move",
	"stack.data-delete",
] as const;

export type StackEvents = {
	change: [StacksEvent];
};

/**
 * The stack model: rows (`StackStore`), the layout of each stack's folders, compose analysis (`validate`), and a view
 * of every stack from Docker's containers. Docker stays the source of truth for containers (D10): the state is derived
 * on each read, and `docker.watch` only tells when to read again. Mutations of one stack are serialised through
 * `queue` (key `stack:<name>`), and a retried request with the same `opId` gets the first answer.
 */
/** `composeText` where the folder did not answer: not a file neod does not read, and not one that is not there. */
class SilentFolder extends StackFileRefused {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(message);
	}
}

export class StackService {
	readonly events = new EventEmitter<StackEvents>();
	readonly store: StackStore;
	readonly env: StackEnv;
	readonly queue: OpQueue<StackOp>;
	/** Put-backs that run now, by stack: a deploy, an action or a delete of it waits for them. */
	private readonly putting = new Map<string, Promise<void>>();
	private retry: NodeJS.Timeout | undefined;
	private retryAfter = 0;
	/** The stacks whose put-back did not work the last time. */
	private readonly failing = new Set<string>();
	readonly deployer: Deployer;
	readonly roots: StackRoots;
	/** The snapshots of the inline stacks' files (`files-snapshot.ts`). */
	readonly files: StackFiles;
	private readonly opts: StackServiceOptions;
	private readonly restarts = new RestartTracker();
	private readonly analysed = new Map<
		string,
		{ services: ComposeService[]; variables: ComposeCheck["variables"] }
	>();
	private readonly deletedHooks: ((stack: StackRow) => void | Promise<void>)[] =
		[];
	private nas: NasHooks | null = null;
	private unwatch: (() => void) | null = null;
	private unwatchBoxes: (() => void) | undefined;
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	private stopped = false;

	constructor(opts: StackServiceOptions) {
		this.opts = opts;
		this.roots = opts.roots;
		this.files =
			opts.files ??
			new StackFiles({ stateRoot: opts.roots.state, clock: opts.clock });
		this.store = new StackStore(opts.db);
		this.env = new StackEnv(
			opts.db,
			this.store,
			opts.secrets,
			{
				require: (name) => this.require(name),
				layoutOf: (row) => this.layoutOf(row),
				variables: (row) => this.variablesOf(row),
				changed: (row) => {
					this.analysed.delete(row.id);
					this.touch(row.name);
				},
			},
			opts.clock,
		);
		this.queue = new OpQueue<StackOp>({
			clock: opts.clock,
			onChange: (key) => this.touch(key.replace(/^stack:/, "")),
		});
		this.events.setMaxListeners(100);
		this.deployer = new Deployer({
			putBackDone: (name) => this.putting.get(name),
			store: this.store,
			env: this.env,
			jobs: opts.jobs,
			clock: opts.clock,
			layoutOf: (row) => this.layoutOf(row),
			putBackRollback: (row) => this.putBackRollback(row),
			// (a git stack's file comes with the checkout, which also puts back what stood in its place)
			// (a deploy really needs the file: a sleeping disk gets its time)
			composeText: (row) =>
				row.source.kind === "git"
					? this.composeTextOrNull(row, true)
					: this.composeText(row, true),
			busy: (name) => this.busyByName().get(name),
			nasMounts: async () =>
				((await opts.storage?.list().catch(() => [])) ?? []).filter(
					(share) => share.name.length <= 100 && share.path.startsWith("/"),
				),
			// not `async`: a stack of this server takes the very same steps as before there were boxes
			gate: (row, next) => {
				if (!isElsewhere(row)) return this.nasGate(row, next);
				this.boxGate(row);
				return Promise.resolve();
			},
			box: (row) => {
				if (!isElsewhere(row)) return undefined;
				const box = onlineBox(opts.boxes, boxOf(row));
				return {
					id: box.id,
					name: box.name,
					address: box.address,
					thisName: opts.boxes?.thisName() ?? "this server",
				};
			},
			// only with a file helper: a host without one has no home folder, and the deploy then has nothing more to wait for
			...(opts.homeBinds
				? {
						home: (row: StackRow) =>
							isElsewhere(row) ? Promise.resolve(null) : this.homeFor(row),
					}
				: {}),
			stopped: (row) => this.nas?.stopped(row),
			touch: (name) => this.touch(name),
			onError: (error) => opts.onError?.(error),
		});
		this.startCreateDeploy = async (row, review) => {
			// the wizard's ticks count for a pasted file alone: it went along with the create as it was shown
			const ticks = row.source.kind === "inline" ? review : undefined;
			const started = await this.deployer.start(row, {
				trigger: "create",
				acknowledge: ticks?.acknowledge ?? [],
				...(ticks ? { reviewed: ticks.riskKeys } : {}),
				// the compose file of a git or folder stack is not one the owner ticked: what needs them waits for them,
				// as on any later deploy, instead of failing for a tick nobody could have given yet
				...(row.source.kind === "inline" ? {} : { gateDetails: true }),
			});
			return started.jobId;
		};
	}

	// ---- NAS storage (3.18) ----

	attachNas(hooks: NasHooks): void {
		this.nas = hooks;
	}

	/**
	 * Refuses a deploy or start while storage it needs is not there; nothing is created on the way. A deploy (`next`) is
	 * judged by what it would mount, a start by what runs.
	 */
	private async nasGate(
		row: StackRow,
		next?: { fromRev?: number },
	): Promise<void> {
		const nas = this.nas;
		if (!nas) return;
		const deps = next
			? await this.nextDeps(nas, row, next.fromRev)
			: await nas.depsOf(row);
		if (deps.length === 0) return;
		const bad = await nas.gates.firstNotReady(deps);
		if (!bad) {
			// a disk is ready there, and it is not the one with the app's data
			const other = this.otherDisk?.(row);
			if (other) throw new NeoError("CONFLICT", other);
			return;
		}
		// a stack that never ran has nothing to start later; a deployed one starts when the storage is back, and only what
		// it runs from is waited for
		const waits =
			row.deployedRev !== null &&
			(!next ||
				(await nas.depsOf(row)).some((d) => depKey(d) === depKey(bad.dep)));
		if (waits) {
			nas.refused(row, bad);
			this.touch(row.name);
		}
		throw new NeoError("CONFLICT", bad.message);
	}

	private async nextDeps(
		nas: NasHooks,
		row: StackRow,
		fromRev: number | undefined,
	): Promise<StackStorageDep[]> {
		const old =
			fromRev === undefined ? null : this.store.revision(row.id, fromRev);
		return nas.nextDepsOf(row, {
			composeText: old
				? old.composeText
				: await this.composeTextOrNull(row, true),
			env: old ? old.envPlain : this.env.snapshotOf(row).plain,
		});
	}

	// ---- other boxes ----

	/** Refuses, with the given words, what a stack on another box cannot do yet. */
	private here(row: StackRow, text: (box: string) => string): void {
		if (isElsewhere(row))
			throw new NeoError("CONFLICT", text(this.boxName(row)));
	}

	/** Refuses, with the given words, when the stack of this name is on another box (nothing happens for one of this server). */
	refuseElsewhere(name: string, text: (box: string) => string): void {
		const row = this.store.byName(name);
		if (row) this.here(row, text);
	}

	/** A stack on another box has no web address yet. */
	assertWeb(name: string): void {
		const row = this.store.byName(name);
		if (!row || !isElsewhere(row)) return;
		throw new NeoError(
			"INVALID",
			BOX_TEXT.web(
				this.boxName(row),
				this.boxAddress(row) ?? "",
				row.direct?.hostPort ?? null,
			),
		);
	}

	boxName(row: StackRow): string {
		return this.opts.boxes?.find(boxOf(row))?.name ?? REMOVED_BOX;
	}

	/** The LAN address of the box of a stack; null for one of this server. */
	boxAddress(row: StackRow): string | null {
		if (!isElsewhere(row)) return null;
		return this.opts.boxes?.find(boxOf(row))?.address ?? "";
	}

	/** Throws while the stack's box takes no work. */
	private boxGate(row: StackRow): void {
		onlineBox(this.opts.boxes, boxOf(row));
	}

	/**
	 * The containers of the stacks that are on other boxes, by stack id. A container belongs to a stack only when the box, the
	 * Compose project and the stack's id label all fit (the box is this server's word, never the other box's). One of a box
	 * that is away never counts as running.
	 */
	private async farContainers(
		rows: StackRow[],
	): Promise<Map<string, FarContainer[]>> {
		const out = new Map<string, FarContainer[]>();
		const far = rows.filter(isElsewhere);
		const docker = this.opts.boxes?.docker;
		if (far.length === 0 || !docker) return out;
		let all: Awaited<ReturnType<typeof docker.remote.containers>> = [];
		try {
			all = await docker.remote.containers({ all: true });
		} catch (error) {
			this.opts.onError?.(error);
		}
		for (const row of far) {
			const mine = all.filter(
				(c) =>
					c.box === boxOf(row) &&
					c.project === row.name &&
					c.labels["dev.neo.stack"] === row.id,
			);
			out.set(
				row.id,
				mine.map((c) =>
					c.offline
						? { ...c, state: "exited" as const, health: null, startedAt: null }
						: c,
				),
			);
		}
		return out;
	}

	private stateOf(
		row: StackRow,
		containers: { state: string; restarts10m: number }[],
		busy: StackOp | null,
	): StackState {
		const state = deriveState(containers, busy);
		const waits = !busy && state !== "running" ? this.nas?.waiting(row) : null;
		if (!waits) return state;
		return waits === "nas" ? "waiting-nas" : "waiting-disk";
	}

	// ---- lifecycle ----

	/** Subscribes to Docker's events; every stack is read again when one of its containers changes. */
	/**
	 * I4, once for every stack when neod starts and before anything reads the state files: a deploy that was cut off after its
	 * marker is finished, so no marker outlives a restart and the readers outside the stack jobs (backups, dumps, the server's
	 * own Compose calls) never see a mix. Files only (a few reads per stack, no Docker), so it does not slow the start; an error
	 * of one stack (or a marker of a newer neod) is reported and the others go on. A stack with a job running is left alone: the
	 * job is the one that settles its files.
	 */
	recoverStates(): void {
		let busy: Map<string, BusyOp>;
		try {
			busy = this.busyByName();
		} catch (error) {
			this.opts.onError?.(error);
			return;
		}
		for (const row of this.store.list()) {
			if (busy.has(row.name) || isElsewhere(row)) continue;
			try {
				recoverApplyState(this.layoutOf(row), { deploy: false });
			} catch (error) {
				this.opts.onError?.(
					new Error(
						`${row.name}: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
		}
	}

	/**
	 * I-8: a rollback whose job ended before its containers were made leaves nothing of it in the folder. The job does
	 * this itself; this is for the one that was killed, or cut off by a restart, and for one whose job could not. A stack
	 * with a job or another operation is left alone and looked at later.
	 */
	putBackRollback(row: StackRow): Promise<void> {
		const running = this.putting.get(row.name);
		if (running) return running;
		const run = this.putBack(row).finally(() => this.putting.delete(row.name));
		this.putting.set(row.name, run);
		return run;
	}

	/** Every put-back that is still open. Never waited for by the start: Docker may be slow or hung. */
	async putBackRollbacks(): Promise<void> {
		try {
			for (const row of this.store.list()) {
				if (this.stopped) return;
				await this.putBackRollback(row);
			}
			if (!this.retry) this.retryAfter = 0;
		} catch (error) {
			this.opts.onError?.(error);
		}
	}

	/**
	 * A put-back that did not work is tried again later, further apart each time. A stack's first failure starts that over:
	 * it does not wait as long as the others have come to.
	 */
	private retryLater(name: string): void {
		if (this.stopped) return;
		if (!this.failing.has(name)) {
			this.failing.add(name);
			this.retryAfter = 0;
			clearTimeout(this.retry);
			this.retry = undefined;
		}
		if (this.retry) return;
		const wait = this.retryAfter || (this.opts.rollbackRetryMs ?? 30_000);
		this.retryAfter = Math.min(wait * 2, 3_600_000);
		this.retry = setTimeout(() => {
			this.retry = undefined;
			void this.putBackRollbacks();
		}, wait);
		this.retry.unref?.();
	}

	private async putBack(row: StackRow): Promise<void> {
		try {
			if (row.source.kind !== "inline" || isElsewhere(row)) return;
			const layout = this.layoutOf(row);
			const rev = borrowedBy(layout);
			if (rev === null || this.stopped) {
				this.failing.delete(row.name);
				return;
			}
			if (
				this.queue.busy(`stack:${row.name}`) ||
				this.deployer.isStarting(row.name) ||
				this.busyByName().has(row.name)
			) {
				this.retryLater(row.name);
				return;
			}
			const told = await undoRollback({
				waitMs: this.opts.dockerWaitMs,
				files: this.files,
				id: row.id,
				name: row.name,
				layout,
				docker: this.opts.docker,
				log: () => {},
			});
			if (told === null) {
				this.failing.delete(row.name);
				return;
			}
			const gone = told.includes(SAVED_GONE);
			if (!gone) this.retryLater(row.name);
			// where the owner looks: at the rollback itself, once however often it was tried
			const note = this.store.revision(row.id, rev)?.note ?? "";
			if (!note.includes(gone ? SAVED_GONE : NOT_BACK)) {
				this.opts.onError?.(new Error(`${row.name}: ${told}`));
				this.store.updateRevision(row.id, rev, {
					note: note === "" ? told : withNotBack(note, told, 500),
				});
			}
		} catch (error) {
			this.opts.onError?.(error);
		}
	}

	/** A stack an operation is under way on (running or waiting for its turn), if there is one. */
	busyWith(): string | null {
		return this.queue.active();
	}

	async start(): Promise<void> {
		this.stopped = false;
		this.store.scrubStoredKeys();
		this.recoverStates();
		if (this.opts.seedMock && seedMockStacks(this))
			await stopSeededStoppedStacks(this.opts.docker);
		this.unwatch = this.opts.docker.watch((event) => this.onDockerEvent(event));
		// the containers of a stack on another box change there
		this.unwatchBoxes = this.opts.boxes?.docker.watch((event) => {
			if (event.box === "local") return;
			for (const row of this.store.list())
				if (
					row.box === event.box &&
					(event.type === "resync" || event.project === row.name)
				)
					this.touch(row.name);
		});
	}

	stop(): void {
		this.stopped = true;
		this.unwatch?.();
		this.unwatch = null;
		this.unwatchBoxes?.();
		this.unwatchBoxes = undefined;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		clearTimeout(this.retry);
		this.retry = undefined;
	}

	private readonly settingsHooks: Array<
		(id: string, patch: StackSettingsInput["patch"]) => void | Promise<void>
	> = [];

	/** Called after a stack's settings were saved (3.11 makes the hooks hostname when a stack turns on webhook mode). */
	onSettings(
		hook: (
			id: string,
			patch: StackSettingsInput["patch"],
		) => void | Promise<void>,
	): void {
		this.settingsHooks.push(hook);
	}

	/** Called after a stack and its rows are gone (3.8 releases routes, 3.11 hostnames). */
	onDeleted(hook: (stack: StackRow) => void | Promise<void>): void {
		this.deletedHooks.push(hook);
	}

	private onDockerEvent(event: DockerEvent): void {
		if (event.type === "resync") {
			for (const row of this.store.list()) this.touch(row.name);
			return;
		}
		if (event.project) this.touch(event.project);
	}

	/** Tells the watchers that `name` changed, after a short pause (a deploy makes many Docker events). */
	touch(name: string): void {
		if (this.stopped || this.timers.has(name)) return;
		const timer = setTimeout(() => {
			this.timers.delete(name);
			void this.publish(name);
		}, 150);
		timer.unref?.();
		this.timers.set(name, timer);
	}

	private async publish(name: string): Promise<void> {
		try {
			const row = this.store.byName(name);
			if (!row) return;
			const stack = (await this.views([row]))[0];
			if (stack) this.events.emit("change", { kind: "upsert", stack });
		} catch (error) {
			this.opts.onError?.(error);
		}
	}

	// ---- layout and projects ----

	get secretsAvailable(): boolean {
		return this.opts.secrets.available;
	}

	clockNow(): number {
		return this.opts.clock();
	}

	layoutOf(row: StackRow): StackLayout {
		return stackLayout(this.roots, row);
	}

	/** The compose project of a stack as `docker compose` is called for it (D3): the override and the env files included. */
	projectOf(row: StackRow): ComposeProject {
		return composeProjectOf(row.name, this.layoutOf(row));
	}

	/** For what runs Compose on this server: a stack on another box has no project here. */
	async project(name: string): Promise<ComposeProject> {
		const row = this.require(name);
		this.here(row, (box) => BOX_TEXT.later("Running Compose for", box));
		// without a frozen model Compose reads the folder's compose file
		const layout = this.layoutOf(row);
		if (!existsSync(layout.frozen)) {
			await mustAnswer([
				layout.projectDir,
				layout.composeFile,
				join(layout.composeDir, ".env"),
			]);
			const unsafe = await readsProblem(
				layout,
				this.opts.docker.compose,
				this.projectOf(row),
				layout.neoDir,
			);
			if (unsafe) throw new NeoError("INVALID", unsafe);
		}
		return this.projectOf(row);
	}

	/**
	 * Whether the stack runs, or waits to run, anything the owner acknowledged as a risk: an edit of its compose text or
	 * variables then changes what a root-equivalent service does, so the router asks for a signed-in session (a stack that does
	 * not exist counts as having none: the call itself says NOT_FOUND).
	 */
	carriesAcknowledgedRisk(name: string): boolean {
		const row = this.store.byName(name);
		if (!row) return false;
		if (row.approval !== null) return true;
		const deployed =
			row.deployedRev === null
				? null
				: this.store.revision(row.id, row.deployedRev);
		return (deployed?.riskKeys.length ?? 0) > 0;
	}

	/** For a change that does not pass through this class: refused when the name is another stack's than the caller's. */
	assertShown(name: string, id: string | undefined): void {
		if (id !== undefined) this.require(name, id);
	}

	/** `id`: the stack the caller was looking at, when it says; the name may be another stack's by now. */
	private require(name: string, id?: string): StackRow {
		const row = this.store.byName(name);
		if (!row)
			throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
		if (id !== undefined && row.id !== id)
			throw new NeoError(
				"CONFLICT",
				`${name} was deleted and made again since this page was read. Reload the page and look at it first.`,
			);
		return row;
	}

	/**
	 * Whether the stack's project folder is neo's own, so a delete may remove it: inline and git stacks always (their folder is
	 * `<projects>/<name>`), a directory stack only when its folder is exactly that (a stack detached from git). The folder of any
	 * other directory stack is the owner's and is never removed.
	 */
	ownsProjectDir(row: StackRow): boolean {
		return ownsProjectDir(row, this.roots.projects);
	}

	/** The project folder neo gives a stack of this name. */
	ownDirOf(name: string): string {
		return resolve(this.roots.projects, name);
	}

	// ---- views ----

	/** Active jobs of the stack kinds, by stack name. */
	busyByName(): Map<string, BusyOp> {
		const out = new Map<string, BusyOp>();
		const active = this.opts.jobs.list({ active: true });
		for (const kind of PROJECT_KINDS) {
			const params = new Map(
				this.opts.jobs
					.activeParams(kind)
					.map((p) => [p.id, p.params as Record<string, unknown>]),
			);
			for (const j of active.filter((a) => a.kind === kind && a.target)) {
				const p = params.get(j.id) ?? {};
				// a restore of files of a host folder or of neo has the item as its target, not a stack
				if (kind === "files.restore" && !p.stack) continue;
				const op: StackOp =
					kind === "stack.delete"
						? "delete"
						: kind === "volume.backup"
							? "backup"
							: kind === "volume.restore" ||
									kind === "dump.restore" ||
									kind === "files.restore"
								? "restore"
								: kind === "stack.data-move" || kind === "stack.data-delete"
									? "data-move"
									: kind === "stack.action"
										? ((p.action as StackOp | undefined) ?? "up")
										: p.trigger === "rollback"
											? "rollback"
											: "deploy";
				const target = j.target as string;
				const earlier = out.get(target);
				if (!earlier || earlier.since > j.createdAt)
					out.set(target, { op, jobId: j.id, since: j.createdAt });
			}
		}
		// a move of the app's data that no job works on any more and that is not settled yet
		for (const open of this.openMoves?.() ?? [])
			if (!out.has(open.stack))
				out.set(open.stack, {
					op: "data-move",
					jobId: null,
					since: open.since,
				});
		return out;
	}

	/** Why the project folder of an app must not be deleted with it, or null (`data/service.ts`). */
	folderHolds?: (row: StackRow) => Promise<string | null>;

	/** The moves of apps' data that are not settled (`data/move.ts`): the app is busy until they are. */
	openMoves?: () => { stack: string; since: number; held: boolean }[];

	private async containersByProject(): Promise<Map<string, ContainerRecord[]>> {
		const out = new Map<string, ContainerRecord[]>();
		let all: ContainerRecord[] = [];
		try {
			// only shown (and asked for the names): one container Docker cannot inspect must not empty every stack
			all = await this.opts.docker.containers({ all: true, partial: true });
		} catch (error) {
			this.opts.onError?.(error);
		}
		for (const c of all) {
			if (!c.project) continue;
			const list = out.get(c.project) ?? [];
			list.push(c);
			out.set(c.project, list);
		}
		return out;
	}

	private async statsById(
		rows: StackRow[] = [],
	): Promise<Map<string, { cpu: number; mem: number }>> {
		const out = new Map<string, { cpu: number; mem: number }>();
		const boxes = this.opts.boxes;
		for (const id of new Set(rows.filter(isElsewhere).map(boxOf)))
			if (boxes?.find(id)?.link === "online")
				for (const [container, numbers] of this.farStatsOf(id))
					out.set(container, numbers);
		try {
			for (const s of await this.opts.docker.stats())
				out.set(s.id, { cpu: s.cpuPercent, mem: s.memoryBytes });
		} catch {
			// no live numbers
		}
		return out;
	}

	private readonly farStats = new Map<
		BoxId,
		{
			at: number;
			asking: boolean;
			stats: Map<string, { cpu: number; mem: number }>;
		}
	>();

	/** The last numbers of a box; asks for new ones in the background, so that no list of this server waits for a box. */
	private farStatsOf(box: BoxId): Map<string, { cpu: number; mem: number }> {
		const entry = this.farStats.get(box) ?? {
			at: Number.NEGATIVE_INFINITY,
			asking: false,
			stats: new Map<string, { cpu: number; mem: number }>(),
		};
		this.farStats.set(box, entry);
		const boxes = this.opts.boxes;
		if (boxes && !entry.asking && this.opts.clock() - entry.at >= SAMPLE_MS) {
			entry.asking = true;
			void (async () => await boxes.docker.on(box).stats())()
				.then((stats) => {
					entry.stats = new Map(
						stats.map((s) => [s.id, { cpu: s.cpuPercent, mem: s.memoryBytes }]),
					);
				})
				// a box that does not answer has no numbers; its lists say that it is away
				.catch(() => entry.stats.clear())
				.finally(() => {
					entry.at = this.opts.clock();
					entry.asking = false;
				});
		}
		return entry.stats;
	}

	private async views(rows: StackRow[]): Promise<Stack[]> {
		const [byProject, far, stats] = await Promise.all([
			this.containersByProject(),
			this.farContainers(rows),
			this.statsById(rows),
		]);
		const busy = this.busyByName();
		const now = this.opts.clock();
		const all = [...byProject.values(), ...far.values()].flat();
		const restarts = this.restarts.observe(all, now);
		return rows.map((row) => {
			const box = isElsewhere(row)
				? (this.opts.boxes?.find(boxOf(row)) ?? null)
				: null;
			const containers = (
				(isElsewhere(row) ? far.get(row.id) : byProject.get(row.name)) ?? []
			).filter((c) => !finishedOneShot(c));
			const withRestarts = containers.map((c) => ({
				state: c.state,
				restarts10m: restarts.get(c.id) ?? 0,
			}));
			const job = busy.get(row.name);
			const queued = this.queue.busy(`stack:${row.name}`);
			const busyOp = job ?? (queued ? { ...queued, jobId: null } : null);
			let cpu: number | null = null;
			let mem: number | null = null;
			for (const c of containers) {
				const s = stats.get(c.id);
				if (!s) continue;
				cpu = (cpu ?? 0) + s.cpu;
				mem = (mem ?? 0) + s.mem;
			}
			const last = this.store.latestRevision(row.id);
			return {
				id: row.id,
				name: row.name as StackName,
				source: row.source.kind,
				gitBranch: row.source.kind === "git" ? row.source.branch : null,
				gitCommit:
					this.store.revision(row.id, row.deployedRev ?? -1)?.commit ?? null,
				tags: row.tags,
				description: row.description,
				state: this.stateOf(row, withRestarts, busyOp?.op ?? null),
				...(this.sleepBadge?.(row.id)
					? { sleep: this.sleepBadge(row.id) }
					: {}),
				busy: busyOp
					? { op: busyOp.op, jobId: busyOp.jobId, since: busyOp.since }
					: null,
				containers: {
					up: containers.filter((c) => c.state === "running").length,
					total: containers.length,
				},
				restarts10m: withRestarts.reduce((n, c) => n + c.restarts10m, 0),
				cpuPercent: cpu === null ? null : Math.round(cpu * 10) / 10,
				memoryBytes: mem === null ? null : Math.round(mem),
				lastDeploy: last
					? {
							rev: last.rev,
							at: last.at,
							trigger: last.trigger,
							result: last.result,
						}
					: null,
				...(this.summaryExtras?.(row) ?? {
					internalUrl: null,
					publicHostnames: [],
				}),
				...(this.iconOf ? { icon: this.iconOf(row) } : {}),
				directPort: row.direct ? String(row.direct.hostPort) : null,
				images: [...new Set(containers.map((c) => c.image))].sort(),
				hasNas: (this.analysed.get(row.id)?.services ?? []).some((s) =>
					s.mounts.some((m) => m.kind === "nas" || m.kind === "nfs-volume"),
				),
				pendingApproval: row.approval !== null,
				ownFolder: this.ownsProjectDir(row),
				...(isElsewhere(row)
					? {
							box: boxOf(row),
							notBackedUp: true,
							...(box && box.link !== "online"
								? { offlineSince: box.since }
								: {}),
						}
					: {}),
				createdAt: row.createdAt,
			};
		});
	}

	/**
	 * Which containers of each stack run, by stack name and compose service: one read of Docker's containers, no stats. The
	 * Desktop view asks it to say that an app's stack is stopped. `null`: Docker did not answer (nothing is known).
	 */
	async runningServices(): Promise<Map<
		string,
		{ total: number; up: number; services: Map<string, number> }
	> | null> {
		let all: ContainerRecord[];
		try {
			all = await this.opts.docker.containers({ all: true });
		} catch (error) {
			this.opts.onError?.(error);
			return null;
		}
		const out = new Map<
			string,
			{ total: number; up: number; services: Map<string, number> }
		>();
		for (const c of all) {
			if (!c.project) continue;
			const entry = out.get(c.project) ?? {
				total: 0,
				up: 0,
				services: new Map<string, number>(),
			};
			entry.total++;
			// a container that is restarting is up as far as "is this stack stopped" goes (a crash loop is not a stopped stack)
			if (c.state === "running" || c.state === "restarting") {
				entry.up++;
				if (c.service)
					entry.services.set(
						c.service,
						(entry.services.get(c.service) ?? 0) + 1,
					);
			}
			out.set(c.project, entry);
		}
		return out;
	}

	/**
	 * What waits, as the browser gets it. The store hides what a key of an older neod spells by its place in the key; a
	 * secret variable's value can stand anywhere in one.
	 */
	private shownApproval(
		row: StackRow,
		approval: NonNullable<StackRow["approval"]>,
	): NonNullable<StackRow["approval"]> {
		const seal = serverSeal(this.opts.secrets, this.env.secretValues(row));
		// the value alone: a code or a service name is never a secret, and hidden it is another setting
		const hidden = (key: string) =>
			mapRiskValue(key, (_code, value) => seal.hide(value));
		return {
			...approval,
			details: approval.details.map(hidden),
			...(approval.allowed ? { allowed: approval.allowed.map(hidden) } : {}),
		};
	}

	async list(): Promise<Stack[]> {
		return this.views(
			this.store.list().sort((a, b) => a.name.localeCompare(b.name)),
		);
	}

	/** The names of the stacks of this server that were deployed. */
	deployedHere(): string[] {
		return this.store
			.list()
			.filter((row) => !isElsewhere(row) && row.deployedRev !== null)
			.map((row) => row.name)
			.sort();
	}

	async get(name: string): Promise<StackDetail | null> {
		const row = this.store.byName(name);
		if (!row) return null;
		const [view] = await this.views([row]);
		if (!view) return null;
		const layout = this.layoutOf(row);
		// (a deployed stack's command line comes from neod's own folder)
		const silent =
			!existsSync(layout.frozen) &&
			(await firstSilent([
				layout.composeFile,
				join(layout.composeDir, ".env"),
			])) !== null;
		const project = silent ? null : this.projectOf(row);
		const containers: (ContainerRecord & Partial<FarContainer>)[] =
			(isElsewhere(row)
				? (await this.farContainers([row])).get(row.id)
				: (await this.containersByProject()).get(row.name)) ?? [];
		const stats = await this.statsById([row]);
		const { services, silent: unanswered, unread } = await this.analysisOf(row);
		const deployed =
			row.deployedRev === null
				? null
				: this.store.revision(row.id, row.deployedRev);
		const text = await this.composeTextOrNull(row);
		let commandLine = "";
		try {
			if (project)
				commandLine = this.opts.docker.compose.commandLine(project, "up");
		} catch {
			// a name the argv builder refuses cannot occur for a stored stack
		}
		return {
			...view,
			sourceSpec: row.source,
			autoDeploy: row.autoDeploy,
			restartPolicy: row.restartPolicy,
			hooks: row.hooks,
			limits: row.limits,
			lanAccess: row.lanAccess,
			projectDir: layout.projectDir,
			composeFile: layout.composeFile,
			neoDir: layout.neoDir,
			commandLine,
			...(unanswered === undefined ? {} : { unanswered }),
			...(unread ? { servicesUnread: true } : {}),
			deployedRev: row.deployedRev,
			composeDirty:
				deployed === null || text === null
					? true
					: deployed.composeSha256 !== sha256Hex(text),
			envDirty: this.env.dirty(row),
			approval: row.approval && this.shownApproval(row, row.approval),
			services,
			containerList: containers.map(
				(c): Container => ({
					id: c.id,
					name: c.name,
					stack: row.name as StackName,
					project: c.project,
					service: c.service,
					image: c.image,
					state: c.state,
					health: c.health,
					exitCode: c.exitCode,
					startedAt: c.startedAt,
					restartCount: c.restartCount,
					ports: c.ports,
					networks: c.networks,
					cpuPercent: stats.get(c.id)?.cpu ?? null,
					memoryBytes: stats.get(c.id)?.mem ?? null,
					// which computer an action on this row has to go to
					...(c.box === undefined
						? {}
						: {
								box: c.box,
								offline: c.offline,
								...(typeof c.seenAt === "number" ? { seenAt: c.seenAt } : {}),
							}),
				}),
			),
			webhook: null,
			poll: null,
			deployKey: null,
			...this.detailExtras?.(row),
		};
	}

	/** The stack's picture (`wireStackIcons`); without it the answers carry none. */
	iconOf?: (row: StackRow) => StackIconRef | null;

	/** Publishing (3.8) adds the internal address and the public names to the summary of a stack. */
	summaryExtras?: (row: StackRow) => {
		directPending?: boolean;
		internalUrl: string | null;
		publicHostnames: string[];
	};

	/** The git source (3.4) adds the webhook, the poll state and the deploy key to the detail of a git stack. */
	detailExtras?: (
		row: StackRow,
	) => Pick<StackDetail, "webhook" | "poll" | "deployKey">;

	/**
	 * The compose text as it is now: the draft of an inline stack, the file of a directory or git stack. Throws
	 * `StackFileRefused` for a file neod does not read. The folder is asked first whether it answers: `patient` is for a
	 * deploy, which waits as long as a sleeping disk may need.
	 */
	async composeText(row: StackRow, patient = false): Promise<string | null> {
		if (row.source.kind === "inline") return row.composeDraft;
		const layout = this.layoutOf(row);
		// a share whose server is gone never answers, and the read below would hold up all of neod with it
		const file = [layout.composeFile];
		const silent = patient
			? await silentForBuild(file, (line) =>
					this.opts.onError?.(new Error(line)),
				)
			: await firstSilent(file);
		if (silent !== null)
			throw new SilentFolder(
				silent,
				`neod does not read ${basename(silent)}: its folder did not answer within ${patient ? 30 : 5} seconds (is the server of that share reachable?). Try again.`,
			);
		const dirs = { root: layout.projectDir };
		try {
			return readStackFile(layout.composeFile, dirs, MAX_YAML);
		} catch (error) {
			if (!(error instanceof StackFileRefused)) throw error;
			// the home folder is asked for only when the file leads out of the stack's own
			const home = await this.linkHome(row);
			if (!home) throw error;
			return readStackFile(layout.composeFile, { ...dirs, home }, MAX_YAML);
		}
	}

	/** `composeText` for what must work with a file neod does not read: what runs is shown and stopped all the same. */
	private async composeTextOrNull(
		row: StackRow,
		patient = false,
	): Promise<string | null> {
		try {
			return await this.composeText(row, patient);
		} catch (error) {
			if (error instanceof StackFileRefused) return null;
			throw error;
		}
	}

	/** The home folder a link of the stack's folder may lead into; none for a git stack or one on another box. */
	private async linkHome(row: StackRow): Promise<string | null> {
		if (row.source.kind === "git" || isElsewhere(row)) return null;
		return (await this.opts.homeBinds?.folder()) ?? null;
	}

	/**
	 * The analysis of the current text, cached until the text or the variables change (a failure gives none). `silent`: a
	 * path the stack names that did not answer, so what it has is not known.
	 */
	private async analysisOf(
		row: StackRow,
		patient = false,
	): Promise<{
		services: ComposeService[];
		variables: ComposeCheck["variables"];
		silent?: string;
		/** The file was not analysed: that no services are listed says nothing about what the stack has. */
		unread?: true;
	}> {
		const cached = this.analysed.get(row.id);
		if (cached) return cached;
		const none = { services: [], variables: [], unread: true as const };
		let text: string | null;
		try {
			text = await this.composeText(row, patient);
		} catch (error) {
			if (error instanceof SilentFolder) return { ...none, silent: error.path };
			if (error instanceof StackFileRefused) return none;
			throw error;
		}
		if (text === null) return none;
		const silentOut: { path?: string } = {};
		const analysedOut: { done?: true } = {};
		try {
			const check = await this.validate(
				{ name: row.name as StackName, text },
				{ silentOut, analysedOut, patient },
			);
			return {
				services: check.services,
				variables: check.variables,
				...(silentOut.path ? { silent: silentOut.path } : {}),
				...(analysedOut.done ? {} : { unread: true as const }),
			};
		} catch {
			return none;
		}
	}

	/**
	 * The services of a stack for what acts on them: throws where they are not known (something the stack names does not
	 * answer, or the compose file cannot be read), which is not a stack without services. `patient` gives a sleeping disk its
	 * 30 seconds.
	 */
	async knownServices(
		name: string,
		o: { patient?: boolean } = {},
	): Promise<ComposeService[]> {
		const row = this.store.byName(name);
		if (!row) return [];
		const found = await this.analysisOf(row, o.patient);
		if (found.silent !== undefined)
			throw new NeoError(
				"UNAVAILABLE",
				noAnswer(found.silent, o.patient ? 30 : 5),
			);
		if (found.unread) throw new NeoError("INVALID", UNREAD_COMPOSE);
		return found.services;
	}

	private async variablesOf(row: StackRow): Promise<ComposeCheck["variables"]> {
		return (await this.analysisOf(row)).variables;
	}

	// ---- create ----

	async create(
		input: CreateStackInput,
		seeds?: Parameters<typeof writeSeeds>[1],
	): Promise<{ name: StackName; jobId: string | null }> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"deploy",
			async () => {
				if (this.store.byName(input.name))
					throw new NeoError(
						"CONFLICT",
						`A stack named ${input.name} already exists`,
					);
				const box = input.box && input.box !== "local" ? input.box : null;
				if (box) await this.checkBoxCreate(box, input, seeds !== undefined);
				else if (input.direct)
					throw new NeoError(
						"INVALID",
						"A direct port is chosen with a new stack only on another computer. Turn it on on the stack's Publishing tab.",
					);
				// a name of this server is taken for an app of a box too: its logs and its disk use are told apart by it
				if ((await this.containersByProject()).has(input.name))
					throw new NeoError(
						"CONFLICT",
						`a compose project named ${input.name} already runs${box ? ` on ${this.opts.boxes?.thisName()}` : ""}; pick another name`,
					);
				const { dataPlace = "system" } = input;
				if (dataPlace !== "system") {
					if (box)
						throw new NeoError(
							"INVALID",
							"The data of an app on another computer stays on that computer's own disk",
						);
					if (!this.dataPlaces)
						throw new NeoError("UNAVAILABLE", "Data disks are not enabled");
					await this.dataPlaces.check(dataPlace);
				}
				const id = newJobId();
				const source = await this.checkedSource(input.source, input.name);
				const layout = stackLayout(this.roots, {
					id,
					name: input.name,
					source,
				});
				// (the folder of a stack on another box is made there, by its first apply)
				if (source.kind !== "directory" && existsSync(layout.projectDir))
					throw new NeoError(
						"CONFLICT",
						`The folder ${layout.projectDir} already exists`,
					);
				const now = this.opts.clock();
				const composeText =
					source.kind === "inline" ? (input.compose ?? "") : null;
				const row: StackRow = {
					id,
					name: input.name,
					...(box ? { box } : {}),
					source,
					tags: input.tags,
					description: input.description,
					autoDeploy: { mode: "manual", pollMinutes: 5 },
					restartPolicy: "compose",
					hooks: { pre: "", post: "" },
					limits: {},
					lanAccess: false,
					composeDraft: composeText,
					draftSha256: composeText === null ? null : sha256Hex(composeText),
					deployedRev: null,
					approval: null,
					direct: null,
					createdAt: now,
					updatedAt: now,
				};
				// The wizard's internal address is the stack's first internal name (a row, like every later one).
				const firstName = input.internal
					? { label: defaultLabel(input.name), ...input.internal }
					: null;
				if (firstName && this.store.labelTaken(firstName.label))
					throw new NeoError(
						"CONFLICT",
						`The name ${firstName.label} is already in use`,
					);
				this.store.insert(row);
				try {
					if (dataPlace !== "system") this.dataPlaces?.set(id, dataPlace);
					if (firstName) this.store.insertExposure(id, firstName, now);
					if (composeText !== null && !box)
						writeComposeFile(layout.composeFile, composeText);
					if (seeds?.length) writeSeeds(layout.projectDir, seeds);
					await this.afterCreate(row, input);
				} catch (error) {
					this.store.delete(id);
					if (dataPlace !== "system") this.dataPlaces?.set(id, "system");
					if (this.opts.secrets.available)
						this.opts.secrets.deletePrefix(`stack/${id}/`);
					if (composeText !== null && !box)
						rmSync(layout.projectDir, { recursive: true, force: true });
					throw error;
				}
				this.touch(row.name);
				const jobId = input.deploy
					? ((await this.startCreateDeploy?.(row, input.review)) ?? null)
					: null;
				return { name: input.name, jobId };
			},
		);
	}

	/** A new stack on another box: an inline one without a web address, and nothing of its name there yet. */
	private async checkBoxCreate(
		id: BoxId,
		input: CreateStackInput,
		seeded: boolean,
	): Promise<void> {
		const box = onlineBox(this.opts.boxes, id);
		const boxes = this.opts.boxes as StackBoxes;
		const refuse = (text: string) => new NeoError("INVALID", text);
		if (input.source.kind !== "inline")
			throw refuse(BOX_TEXT.source(boxes.thisName(), box.name));
		if (input.internal || input.publicHostname)
			throw refuse(BOX_TEXT.web(box.name, box.address, null));
		if (seeded) throw refuse(BOX_TEXT.files(box.name));
		const found = await boxes.docker.stacksOf(id).check(input.name);
		if (!found.docker)
			throw new NeoError("CONFLICT", `Docker does not answer on ${box.name}`);
		if (found.arch !== process.arch)
			throw refuse(
				`${box.name} has another kind of processor; apps cannot run there.`,
			);
		const taken = found.project
			? `A compose project named ${input.name} already runs on ${box.name}`
			: found.folder || found.owner !== null
				? `Files of an app named ${input.name} are already on ${box.name}`
				: null;
		if (taken) throw new NeoError("CONFLICT", `${taken}; pick another name`);
	}

	/** What `create` does once the row exists: the variables of the form; later cards add `createSteps`. */
	private async afterCreate(
		row: StackRow,
		input: CreateStackInput,
	): Promise<void> {
		if (input.env.length > 0) this.env.setMany(row.name, input.env);
		await this.createSteps?.(row, input);
		if (input.direct) await this.createDirect?.(row, input.direct);
	}

	/** Publishing stores the direct port of a new stack, with the checks of its own switch; it refuses by throwing. */
	createDirect?: (
		row: StackRow,
		direct: NonNullable<CreateStackInput["direct"]>,
	) => Promise<void>;

	/** Later cards add their steps of `create` here (3.7: the fixed address of the published service). */
	createSteps?: (
		row: StackRow,
		input: CreateStackInput,
	) => Promise<void> | void;
	/**
	 * The first deploy of a new stack (a job). The ticks of the wizard's Review step go with a pasted file; what they do
	 * not cover, and any risk of a git or folder stack, waits for the owner. Without ticks a risky file fails there.
	 */
	startCreateDeploy?: (
		row: StackRow,
		review?: CreateStackInput["review"],
	) => Promise<string | null>;

	private async checkedSource(
		source: StackSource,
		name: string,
	): Promise<StackSource> {
		if (source.kind !== "directory") return source;
		await mustAnswer([source.path]);
		const found = await checkDirectorySource(source.path, {
			roots: this.opts.directoryRoots ?? DIRECTORY_ROOTS,
		});
		const file = join(source.path, source.composeFile);
		if (found.composeFile !== source.composeFile && !existsSync(file))
			throw new NeoError(
				"INVALID",
				`${source.composeFile} is not in ${source.path}`,
			);
		const same = this.store
			.list()
			.find(
				(s) => s.source.kind === "directory" && s.source.path === source.path,
			);
		if (same)
			throw new NeoError(
				"CONFLICT",
				`The folder ${source.path} already belongs to the stack ${same.name}`,
			);
		void name;
		return source;
	}

	// ---- compose text ----

	async composeGet(name: string): Promise<ComposeGetResult> {
		const row = this.require(name);
		const text = (await this.composeText(row)) ?? "";
		const deployed =
			row.deployedRev === null
				? null
				: this.store.revision(row.id, row.deployedRev);
		return {
			text,
			sha256: sha256Hex(text),
			readKey: this.opts.secrets.available
				? this.opts.secrets.mac("neo-compose-read:v1", text)
				: null,
			deployedSha256: deployed?.composeSha256 ?? null,
			deployedText: deployed?.composeText ?? null,
			readOnly: row.source.kind !== "inline",
		};
	}

	async composeSave(input: ComposeSaveInput): Promise<{ sha256: string }> {
		return this.queue.run(
			`stack:${input.name}`,
			`save:${input.name}:${input.baseSha256}:${sha256Hex(input.text)}`,
			"deploy",
			async () => {
				const row = this.require(input.name);
				if (row.source.kind !== "inline")
					throw new NeoError(
						"INVALID",
						"edit the file in its directory or repository",
					);
				const current = row.composeDraft ?? "";
				if (sha256Hex(current) !== input.baseSha256)
					throw new NeoError(
						"CONFLICT",
						"The file changed since you opened it; reload it first",
					);
				const sha = sha256Hex(input.text);
				// Saved even when invalid: the editor shows the issues, and deploy refuses an invalid draft.
				// the file of a stack on another box is written there, by the next deploy
				if (!isElsewhere(row)) {
					const layout = this.layoutOf(row);
					await mustAnswer([layout.projectDir]);
					writeComposeFile(layout.composeFile, input.text);
				}
				this.store.update(
					row.id,
					{ composeDraft: input.text, draftSha256: sha },
					this.opts.clock(),
				);
				this.analysed.delete(row.id);
				this.touch(row.name);
				return { sha256: sha };
			},
		);
	}

	// ---- home folder ----

	/**
	 * The look at every path of `model` and of the panel mounts that lies in the login user's home folder; null when there is
	 * no home folder to judge by (no file helper, or the mock host's `/`).
	 */
	private async homeReport(
		model: ComposeModel,
		dirs: { root: string; base: string },
		panel: { source: string }[],
		/** The home folder the deploy already asked the file helper for: not asked again (an answer that fails now is no "no home"). */
		known?: string,
	): Promise<HomeReport | null> {
		const binds = this.opts.homeBinds;
		const folder = known ?? (binds ? await binds.folder() : null);
		if (!binds || folder === null) return null;
		return binds.report(
			[
				...homeRefsOf(model, dirs, folder).map((ref) => ref.path),
				...panel.map((m) => m.source),
			],
			folder,
		);
	}

	/**
	 * What the deploy job is told about the home folder: the look at the panel mounts and at the paths of the stack's own
	 * compose file. A git stack's file comes with the checkout inside the job, so only its panel mounts are looked at here;
	 * the job refuses a home path of such a file (nothing was looked at). Never throws: no answer is a missing look. "down":
	 * the file helper does not answer, so no home folder is known; the job then refuses every path of the stack in /home.
	 */
	private async homeFor(row: StackRow): Promise<HomeReport | "down" | null> {
		const binds = this.opts.homeBinds;
		if (!binds) return null;
		const probed = await binds.probe();
		if (probed === "down") return "down";
		if (probed === null) return null;
		// From here the host has a home folder: the folder that was probed is used throughout, so a file helper that fails
		// after the first answer is never read as "no home folder" (the verdicts it cannot give are refusals).
		const panel = panelMountsOf(this.opts.db, row.id);
		try {
			if (row.source.kind !== "git") {
				const text = await this.composeText(row);
				if (text !== null) {
					const out: { report: HomeReport | null } = { report: null };
					await this.validate(
						{ name: row.name, text },
						{ homeOut: out, homeFolder: probed, patient: true },
					);
					if (out.report) return out.report;
				}
			}
		} catch {
			// the job refuses what was not looked at
		}
		return binds.report(
			panel.map((m) => m.source),
			probed,
		);
	}

	// ---- validate ----

	/**
	 * Runs `compose config` twice on a private copy (interpolated for the model, not interpolated for the variables) and
	 * applies the compose policy. The interpolated model stays in memory: it is never logged or returned.
	 */
	async validate(
		input: ComposeValidateInput,
		/** The variables a new stack will get (the App Store's preview, with placeholders for the secrets). */
		o: {
			env?: EnvVarInput[];
			/** Gets the look at the home folder paths that this check made (the deploy hands it to its job). */
			homeOut?: { report: HomeReport | null };
			/** The home folder the caller already has (the deploy's probe): the look at the home paths does not ask for it again. */
			homeFolder?: string;
			/** Gets the path that did not answer, when one did not. */
			silentOut?: { path?: string };
			/** Set when the file was analysed to the end: a check that stops earlier lists no services, which says nothing. */
			analysedOut?: { done?: true };
			/** A deploy asks: a sleeping disk gets its 30 seconds. */
			patient?: boolean;
		} = {},
	): Promise<ComposeCheck> {
		const row = input.name ? this.store.byName(input.name) : null;
		const source: StackSource = row?.source ??
			input.source ?? { kind: "inline" };
		const boxId = row ? boxOf(row) : (input.box ?? "local");
		const far = boxId !== "local";
		const boxLabel = this.opts.boxes?.find(boxId)?.name ?? REMOVED_BOX;
		const nasMounts = (await this.opts.storage?.list().catch(() => [])) ?? [];
		const base = this.opts.tmpDir ?? join(tmpdir(), "neo-stacks-validate");
		mkdirSync(base, { recursive: true, mode: 0o700 });
		const work = mkdtempSync(join(base, "v-"));
		/**
		 * The check of a stack where one of `paths` does not answer, else null. Asked before anything here looks at them: a
		 * share whose server is gone would hold up all of neod.
		 */
		const quiet = async (paths: string[]): Promise<ComposeCheck | null> => {
			if (far) return null;
			const path = o.patient
				? await silentForBuild(paths, (line) =>
						this.opts.onError?.(new Error(line)),
					)
				: await firstSilent(paths);
			if (path === null) return null;
			if (o.silentOut) o.silentOut.path = path;
			return {
				ok: false,
				issues: [
					{
						severity: "error",
						code: "nas-down",
						service: null,
						message: noAnswer(path, o.patient ? 30 : 5),
						line: null,
					},
				],
				services: [],
				variables: [],
				risks: [],
			};
		};
		try {
			let directory: string;
			/** The folder the stack's own paths must stay in: `directory`, but the checkout for a git stack. */
			let projectRoot: string | null = null;
			let file: string;
			if (source.kind === "inline") {
				// A new stack has no folder yet: its relative paths are judged under the folder it will get.
				const intended = row
					? this.layoutOf(row).projectDir
					: input.name
						? join(this.roots.projects, input.name)
						: work;
				const gone = await quiet([intended]);
				if (gone) return gone;
				// a folder of this server says nothing about a stack on another box
				directory = !far && existsSync(intended) ? intended : work;
				file = join(work, "compose.yaml");
				writeFileAtomic(file, input.text, { mode: 0o600 });
			} else if (source.kind === "directory") {
				directory = source.path;
				file = join(source.path, source.composeFile);
			} else {
				const l = row ? this.layoutOf(row) : null;
				if (!l)
					throw new NeoError(
						"INVALID",
						"a git stack is checked after its first pull",
					);
				// Compose's project directory: the compose file's folder (the checkout for a file at the root)
				directory = l.composeDir;
				projectRoot = l.projectDir;
				file = l.composeFile;
			}
			const gone = await quiet([
				projectRoot ?? directory,
				file,
				join(directory, ".env"),
			]);
			if (gone) return gone;
			// what the text names on a share, before the checks below follow those paths
			let text: string | null = input.text;
			if (source.kind !== "inline")
				try {
					text = readStackFile(
						file,
						{ root: projectRoot ?? directory },
						MAX_YAML,
					);
				} catch {
					// (a file neod does not read: the checks below say why)
					text = null;
				}
			const goneThere = await quiet(text?.match(NAS_TOKEN) ?? []);
			if (goneThere) return goneThere;
			const envFiles = await this.validationEnv(row, work);
			if (!row && o.env && o.env.length > 0) {
				const file = join(work, "new.env");
				writeEnvFile(file, o.env);
				envFiles.push(file);
			}
			const project: ComposeProject = {
				name: row?.name ?? input.name ?? "validate",
				directory,
				// a stack that exists: its folder and its state folder; a new one has only the private folder of this check
				...(projectRoot ? { root: projectRoot } : {}),
				reads: row
					? [
							this.layoutOf(row).neoDir,
							// where the check runs in its private folder (another box, a folder that is not there), that too
							...(directory === work ? [work] : []),
						]
					: [work],
				files: [file],
				envFiles: withProjectEnv(directory, envFiles, existsSync),
			};
			const asIssues = (refusals: BoxRefusal[]) =>
				refusals.map(
					(refusal): ComposeIssue => ({
						severity: "error",
						code: refusal.code === "env-file" ? "env-file" : "refused-path",
						service: refusal.service,
						message: boxRefusalText(refusal, {
							box: boxLabel,
							thisName: this.opts.boxes?.thisName() ?? "this server",
						}),
						line: null,
					}),
				);
			// what another box refuses is said in this server's words also when Compose here cannot read the file
			const written = far
				? asIssues(boxWrittenRules(directory, input.text))
				: [];
			// what a key is made with, and what no sentence of this check may hold
			// (a new stack's secrets are those it will get: its keys then read as its deploy's)
			const seal = serverSeal(
				this.opts.secrets,
				row
					? this.env.secretValues(row)
					: (o.env ?? []).flatMap((e) =>
							e.kind === "secret" ? [e.value] : [],
						),
			);
			const unreadable = (error: unknown): ComposeCheck => {
				const check = failedCheck(error);
				return written.length > 0
					? { ...check, issues: written }
					: {
							...check,
							issues: check.issues.map((i) => ({
								...i,
								message: seal.hide(hideUserinfo(i.message)),
							})),
						};
			};
			const linkHome =
				far || source.kind === "git"
					? null
					: (o.homeFolder ?? (await this.opts.homeBinds?.folder()) ?? null);
			// before Compose: what it cannot read it quotes, and a pipe it waits for
			const reads = {
				composeFile: file,
				composeDir: directory,
				projectDir: projectRoot ?? directory,
				home: linkHome,
				own: source.kind === "inline",
			};
			const refusedCheck = (issues: ComposeIssue[]) =>
				rewriteWork(
					{
						ok: false,
						// (the box's own reasons say it better than what is not here)
						issues: written.length > 0 ? written : issues,
						services: [],
						variables: [],
						risks: [],
					},
					work,
					row
						? this.layoutOf(row).projectDir
						: input.name
							? join(this.roots.projects, input.name)
							: null,
				);
			const refs = composeReads(reads);
			if (refs.issues.length > 0) return refusedCheck(refs.issues);
			const compose = this.opts.docker.compose;
			let raw: Awaited<ReturnType<typeof compose.config>>["model"] | undefined;
			try {
				raw = (await compose.config(project, { interpolate: false })).model;
			} catch (error) {
				return unreadable(error);
			}
			const where = { root: projectRoot ?? directory, base: directory };
			const rawGone = await quiet(namedByModel(raw, where));
			if (rawGone) return rawGone;
			// the paths with a variable, and what Compose itself lists, before it opens one of them
			const judged = {
				base: directory,
				projectDir: reads.projectDir,
				...stackReader(reads),
			};
			let unsafe: ComposeIssue[];
			try {
				unsafe = [
					...rawRefIssues(raw, refs.variables, judged),
					...(await variableRefIssues({
						...judged,
						variables: refs.variables,
						compose,
						project,
						work,
					})),
				];
			} catch (error) {
				return unreadable(error);
			}
			if (unsafe.length > 0) return refusedCheck(unsafe);
			let interpolated: Awaited<ReturnType<typeof compose.config>>;
			try {
				interpolated = await compose.config(project, { interpolate: true });
			} catch (error) {
				const check = unreadable(error);
				const ctx: AnalyzeContext = {
					projectDir: projectRoot ?? directory,
					baseDir: directory,
					nasMounts,
					warnings: [],
					rawModel: raw,
				};
				return { ...check, variables: variablesOf(raw, ctx.warnings) };
			}
			// The same inputs as the deploy job's gate (other stacks, the panel mounts), so that the dialog asks for what
			// the job will ask for (G1-5 I-13). A new stack has neither.
			const panel = row && !far ? panelMountsOf(this.opts.db, row.id) : [];
			// (with what the deployed model names, which the check compares with)
			const layout = row && !far ? this.layoutOf(row) : null;
			const before = layout ? frozenModel(layout) : null;
			const namedGone = await quiet([
				...namedByModel(interpolated.model, where),
				...panel.map((m) => m.source),
				...(before ? namedByModel(before, where) : []),
			]);
			if (namedGone) return namedGone;
			// a stack on another box shares no paths with the stacks here, and has no home folder or NAS share
			const others =
				row && !far
					? await deployedFootprints(this.store, this.roots, row, {
							panelOf: (id) => panelMountsOf(this.opts.db, id),
							volumes: () => this.opts.docker.volumes(),
							// (another stack's silent share does not stop this check; the deploy job compares again)
							skipSilent: true,
						}).catch(() => [])
					: [];
			const home = far
				? null
				: await this.homeReport(
						interpolated.model,
						{ root: projectRoot ?? directory, base: directory },
						panel,
						o.homeFolder,
					);
			if (o.homeOut) o.homeOut.report = home;
			const result = analyzeCompose(interpolated.model, {
				linkHome,
				projectDir: projectRoot ?? directory,
				baseDir: directory,
				panel,
				home,
				others,
				nasMounts,
				warnings: interpolated.warnings,
				rawModel: raw,
				// the text as written (inline: in the private folder, where a relative path starts from the intended one)
				composeFile: {
					path: file,
					base: source.kind === "inline" ? directory : dirname(file),
				},
				policy: this.opts.policy ?? DEFAULT_POLICY,
				existing: far
					? undefined
					: await externalInventory(interpolated.model, this.opts.docker).catch(
							() => undefined,
						),
				seal,
			});
			const { flags, ...found } = result;
			const allowed = row
				? await this.allowedOf(row, flags, {
						work,
						directory,
						root: projectRoot ?? directory,
						home: home?.folder,
						linkHome,
						others,
						panel,
						seal,
					})
				: undefined;
			const refusals = far
				? asIssues(
						boxStackRules(interpolated.model, directory, {
							composeText: input.text,
							rawModel: raw,
						}),
					)
				: [];
			const check = {
				...found,
				ok: found.ok && refusals.length === 0,
				issues: [...refusals, ...found.issues],
				...(allowed ? { allowed } : {}),
				// a new file is checked in a private folder: its keys name the stack's own folder by a word, so that the
				// deploy can compare the ticks of the wizard's Review step with what it finds
				...(!row && source.kind === "inline"
					? { riskKeys: inStackFolder(found.riskKeys ?? [], directory) }
					: {}),
			};
			if (o.analysedOut) o.analysedOut.done = true;
			// (not what an editor has open and has not saved: what acts on the services reads the stored file)
			if (row && (source.kind !== "inline" || input.text === row.composeDraft))
				this.analysed.set(row.id, {
					services: check.services,
					variables: check.variables,
				});
			return rewriteWork(
				check,
				work,
				row
					? this.layoutOf(row).projectDir
					: input.name
						? join(this.roots.projects, input.name)
						: null,
			);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}

	/**
	 * Which of the flags of a check of `row` its deployed revision was allowed already (the editor's check shows them
	 * without a tick). The same rule as the deploy's.
	 */
	private async allowedOf(
		row: StackRow,
		flags: RiskFlag[],
		o: {
			work: string;
			/** Where the check resolved relative paths, and the folder they must stay in. */
			directory: string;
			root: string;
			home: string | undefined;
			linkHome: string | null;
			others: Footprint[];
			panel: PanelMount[];
			seal: Seal;
		},
	): Promise<string[] | undefined> {
		const deployed =
			row.deployedRev === null
				? null
				: this.store.revision(row.id, row.deployedRev);
		if (!deployed) return undefined;
		const far = isElsewhere(row);
		// the check of a stack on another box runs in a private folder: its own folder is named by a word on both sides
		const folder = this.layoutOf(row).projectDir;
		const here = (key: string) =>
			far ? (inStackFolder([key], o.directory)[0] as string) : key;
		const there = (keys: string[]) =>
			far ? inStackFolder(keys, folder) : keys;
		const judged = flags
			.filter((f) => f.code !== "published_ports")
			.map((f) => ({ ...f, detail: here(f.detail) }));
		const policy = this.opts.policy ?? DEFAULT_POLICY;
		const asked = await notAllowed(judged, there(deployed.riskKeys), async () =>
			there(
				await modelKeys(
					far
						? await revisionModel({
								row,
								revision: deployed,
								compose: this.opts.docker.compose,
								env: this.env,
								work: join(o.work, "running"),
								folder,
							})
						: frozenModel(this.layoutOf(row)),
					{
						docker: this.opts.docker,
						dirs: far
							? { root: folder, base: folder }
							: { root: o.root, base: o.directory, linkHome: o.linkHome },
						policy: { ...policy, ...(o.home ? { home: o.home } : {}) },
						others: o.others,
						panel: o.panel,
						seal: o.seal,
					},
				),
			),
		);
		return flags
			.filter((f) => f.code !== "published_ports")
			.flatMap((f, i) =>
				asked.includes(riskKey(judged[i] as RiskFlag)) ? [] : [riskKey(f)],
			);
	}

	/** The env files `validate` interpolates with, in its private folder: plain values, and secrets when the key is loaded. */
	private async validationEnv(
		row: StackRow | null,
		work: string,
	): Promise<string[]> {
		if (!row) return [];
		try {
			const m = this.env.materialise(row, { dir: work });
			return [m.stackEnv, m.secretsEnv];
		} catch (error) {
			if (!(error instanceof NeoError) || error.code !== "UNAVAILABLE")
				throw error;
			const m = this.env.materialise(row, { dir: work, secrets: false });
			return [m.stackEnv];
		}
	}

	// ---- revisions ----

	async revisions(name: string, limit: number): Promise<Revision[]> {
		const row = this.require(name);
		return this.store.revisions(row.id, limit).map(
			(r): Revision => ({
				rev: r.rev,
				at: r.at,
				trigger: r.trigger,
				message: r.message,
				commit: r.commit,
				composeSha256: r.composeSha256,
				result: r.result,
				durationMs: r.durationMs,
				note: r.note,
				jobId: r.jobId,
				images: r.images,
				filesVersioned: r.filesCommit !== null,
				filesChanged: r.filesChanged,
				filesNote: r.filesNote,
			}),
		);
	}

	/**
	 * The folder of an inline stack against the snapshot of its deployed revision (the Files tab's banner). `none` for a
	 * stack that has no snapshot to compare with: not deployed yet, not an inline stack, or files that were not versioned
	 * (then `note` says why).
	 */
	async filesStatus(name: string): Promise<FilesStatus> {
		const row = this.require(name);
		const deployed =
			row.deployedRev === null
				? null
				: this.store.revision(row.id, row.deployedRev);
		// the folder and the versions of a stack on another box are there, not here
		if (isElsewhere(row))
			return {
				state: "none",
				deployedRev: row.deployedRev,
				changed: 0,
				paths: [],
				note: BOX_TEXT.files(this.boxName(row)),
			};
		if (row.source.kind !== "inline" || !deployed?.filesCommit) {
			return {
				state: "none",
				deployedRev: row.deployedRev,
				changed: 0,
				paths: [],
				note:
					row.source.kind === "inline" ? (deployed?.filesNote ?? null) : null,
			};
		}
		return this.files.status({
			id: row.id,
			dir: this.layoutOf(row).projectDir,
			deployedRev: deployed.rev,
			deployedCommit: deployed.filesCommit,
			excludePaths: await this.liveDataOf(row.id, deployed.filesCommit),
		});
	}

	/** One file of a revision against the revision before it. NOT_FOUND when it is not in that revision's change list. */
	async filesDiff(input: FilesDiffInput): Promise<FilesDiff> {
		const row = this.require(input.name);
		this.here(row, BOX_TEXT.files);
		const revision = this.store.revision(row.id, input.rev);
		const changed = revision?.filesChanged ?? null;
		if (
			!revision?.filesCommit ||
			!changed ||
			// a list cut at its limit does not name every file: the diff itself then decides
			(changed.total <= changed.entries.length &&
				!changed.entries.some((e) => e.path === input.path))
		) {
			throw new NeoError(
				"NOT_FOUND",
				"That file did not change in this revision",
			);
		}
		const before = this.store
			.revisions(row.id, 1000)
			.find((r) => r.rev < input.rev && r.filesCommit !== null);
		return this.files.diff({
			id: row.id,
			commit: revision.filesCommit,
			previousCommit: before?.filesCommit ?? null,
			path: input.path,
		});
	}

	/** What a rollback to `rev` would do to the files (the dry run the dialog lists). */
	async filesRestorePlan(
		input: FilesRestorePlanInput,
	): Promise<FilesRestorePlan> {
		const row = this.require(input.name);
		this.here(row, BOX_TEXT.restorePlan);
		const target = this.store.revision(row.id, input.rev);
		if (!target) {
			throw new NeoError(
				"NOT_FOUND",
				`The stack ${input.name} has no revision ${input.rev}`,
			);
		}
		if (row.source.kind !== "inline") {
			return {
				versioned: false,
				note: "Files are not versioned for this kind of stack",
				replace: [],
				create: [],
				delete: [],
				total: 0,
			};
		}
		const layout = this.layoutOf(row);
		return this.files.restorePlan({
			id: row.id,
			dir: layout.projectDir,
			rev: input.rev,
			targetCommit: target.filesCommit,
			// I-1: the same set the rollback job leaves alone
			currentExclude: await protectedPaths({
				files: this.files,
				store: this.store,
				db: this.opts.db,
				row,
				layout,
				targetRev: input.rev,
			}),
		});
	}

	/**
	 * The real path of a directory stack's folder, judged again by the rule of its creation (final review I-1): the folder the
	 * Assistant's file tools are confined to. A folder that was moved or replaced by a link that leads out of the roots is INVALID.
	 */
	async directoryFolder(name: string): Promise<string> {
		const row = this.require(name);
		if (row.source.kind !== "directory") {
			throw new NeoError(
				"INVALID",
				`The stack ${name} is not a directory stack`,
			);
		}
		const elsewhere = new NeoError(
			"INVALID",
			`The folder of the stack ${name} was moved or replaced by a link that leads elsewhere`,
		);
		let real: string;
		try {
			real = await realpath(this.layoutOf(row).projectDir);
		} catch {
			throw new NeoError(
				"INVALID",
				`The folder of the stack ${name} is missing`,
			);
		}
		try {
			checkDirectoryReal(real, this.opts.directoryRoots ?? DIRECTORY_ROOTS);
		} catch {
			throw elsewhere;
		}
		return real;
	}

	/** The paths that were live data (bind-mounted) when a snapshot was taken. */
	private async liveDataOf(id: string, commit: string): Promise<string[]> {
		try {
			return await this.files.excluded(id, commit);
		} catch {
			return [];
		}
	}

	/** The deploy history of a stack (see `listDeployments`). */
	async deployments(name: string, limit: number): Promise<Deployment[]> {
		this.require(name);
		return listDeployments(this.opts.jobs, this.store, name, limit);
	}

	/**
	 * The last successful deploy as it may be shown: files of the state folder only, never `frozen.json`. Both texts were
	 * redacted when the deploy wrote them. A stack deployed before the redacted copy of the override existed has only the
	 * override Compose runs, so today's secret values are taken out of that one here.
	 */
	deployedView(name: string): DeployedView {
		const row = this.require(name);
		// this server keeps no state folder for a stack on another box: the revision has the redacted override
		if (isElsewhere(row))
			return {
				override:
					row.deployedRev === null
						? null
						: (this.store.revision(row.id, row.deployedRev)?.overrideText ??
							null),
				merged: null,
				mergeFailed: false,
			};
		const layout = this.layoutOf(row);
		const shown = readTextOrNull(layout.deployedOverride);
		const merged = readTextOrNull(layout.deployed);
		// such a deploy writes the merged text too, unless Compose could not make it
		if (shown !== null)
			return { override: shown, merged, mergeFailed: merged === null };
		const redactor = new ValueRedactor();
		redactor.learn(this.env.secretValues(row));
		const override = readTextOrNull(layout.override);
		return {
			override: override === null ? null : redactor.apply(override),
			merged,
			mergeFailed: false,
		};
	}

	async revisionCompose(name: string, rev: number): Promise<{ text: string }> {
		const row = this.require(name);
		const revision = this.store.revision(row.id, rev);
		if (!revision)
			throw new NeoError(
				"NOT_FOUND",
				`The stack ${name} has no revision ${rev}`,
			);
		return { text: revision.composeText };
	}

	// ---- delete ----

	/**
	 * Starts the `stack.delete` job. The rows, secrets, addresses, hostnames and routes go when the job ends well
	 * (`finalizeDelete`), so a failed `down` leaves a stack that can be tried again.
	 */
	async delete(input: DeleteStackInput): Promise<{ jobId: string }> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"delete",
			async () => {
				await this.putting.get(input.name);
				const row = this.require(input.name, input.id);
				// an app on another box is removed there: its box has to be at hand
				// a removed one can be asked nothing: the delete only forgets what is kept here
				const gone =
					isElsewhere(row) && this.opts.boxes?.gone(boxOf(row)) === true;
				const box =
					isElsewhere(row) && !gone
						? onlineBox(this.opts.boxes, boxOf(row))
						: null;
				if (input.confirm !== row.name)
					throw new NeoError("INVALID", "Type the stack's name to confirm");
				const active = this.busyByName().get(row.name);
				// a move of its data that nothing works on is over with the app: it must not keep the app for ever
				const settling = this.openMoves?.().find((m) => m.stack === row.name);
				if (active && (active.jobId !== null || settling?.held !== false))
					throw new NeoError("CONFLICT", busyText(active.op));
				if (input.removeProjectDir && this.ownsProjectDir(row)) {
					const holds = await this.folderHolds?.(row);
					if (holds) throw new NeoError("CONFLICT", holds);
				}
				const l = this.layoutOf(row);
				const job = await this.opts.jobs.start("stack.delete", {
					...(box ? { box: { id: box.id, name: box.name } } : {}),
					...(gone ? { forgetOnly: true } : {}),
					stack: row.name,
					stackId: row.id,
					sourceKind: row.source.kind,
					projectDir: l.projectDir,
					composeDir: l.composeDir,
					composeFile: l.composeFile,
					neoDir: l.neoDir,
					projectsRoot: this.roots.projects,
					removeVolumes: input.removeVolumes,
					removeProjectDir: input.removeProjectDir && this.ownsProjectDir(row),
				});
				this.watchDelete(row, job.id);
				return { jobId: job.id };
			},
		);
	}

	private watchDelete(row: StackRow, jobId: string): void {
		const unwatch = this.opts.jobs.watch(jobId, (view) => {
			if (view.state === "succeeded") {
				queueMicrotask(() => unwatch());
				void this.finalizeDelete(row.name, jobId).catch((e) =>
					this.opts.onError?.(e),
				);
			} else if (view.state !== "running" && view.state !== "queued") {
				queueMicrotask(() => unwatch());
				this.touch(row.name);
			}
		});
	}

	/** How many apps neod keeps that run on `box`. */
	countOn(box: string): number {
		return this.store.list().filter((row) => boxOf(row) === box).length;
	}

	/**
	 * Whether a job of an app works on `box`. With `away` (the box does not answer) a job the owner has cancelled does not
	 * count: it waits for a computer that may never answer again, and such a box has to be removable.
	 */
	changingOn(box: string, away: boolean): boolean {
		return this.opts.jobs
			.activeOn(box as BoxId)
			.some(
				(job) =>
					job.kind.startsWith("stack.") &&
					!(away && this.opts.jobs.row(job.id)?.remote === "cancel"),
			);
	}

	/** The box is removed with "forget": what this server keeps of its apps goes. Nothing on the box is touched. */
	async forgetBox(box: string): Promise<void> {
		for (const row of this.store.list())
			if (boxOf(row) === box) await this.finalizeDelete(row.name);
	}

	/** Where the data of a new app goes (`data/service.ts`). */
	dataPlaces?: {
		/** Refuses a disk that is not there. */
		check: (place: StackDataPlace) => Promise<void>;
		set: (stackId: string, place: StackDataPlace) => void;
		of: (stackId: string) => StackDataPlace;
	};

	/** An app is to run and waits for storage (`nas-watch.ts`): it is started when that is there. */
	waitsForStorage(row: StackRow): void {
		this.nas?.wanted(row);
	}

	/** Why the data neod placed for this stack is not at hand though its place has a disk, or null (`data/service.ts`). */
	otherDisk?: (row: StackRow) => string | null;

	/** Before the rows of a deleted stack go: its data that neod placed is written down as kept, or deleted (`data/service.ts`). */
	dataOfDeleted?: (
		row: StackRow,
		o: { removeData: boolean; removeFolder: boolean },
	) => Promise<void>;

	/**
	 * Removes the rows of a stack whose delete job succeeded; the hooks release what other services hold for it. `jobId`: that job, which
	 * says what of the stack's data was to go too.
	 */
	async finalizeDelete(name: string, jobId?: string): Promise<void> {
		const row = this.store.byName(name);
		if (!row) return;
		const asked = jobId
			? (this.opts.jobs.row(jobId)?.params as
					| { removeVolumes?: unknown; removeProjectDir?: unknown }
					| undefined)
			: undefined;
		await this.dataOfDeleted?.(row, {
			removeData: asked?.removeVolumes === true,
			removeFolder: asked?.removeProjectDir === true,
		});
		this.store.delete(row.id);
		if (this.opts.secrets.available)
			this.opts.secrets.deletePrefix(`stack/${row.id}/`);
		rmSync(this.layoutOf(row).neoDir, { recursive: true, force: true });
		this.analysed.delete(row.id);
		for (const hook of this.deletedHooks) {
			try {
				await hook(row);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
		this.events.emit("change", { kind: "remove", name: row.name as StackName });
	}

	/**
	 * Startup: a delete job that finished while neo was down still has its rows. One that still runs on another box (its
	 * unit outlives this server) is watched again: the rows go when the box says it is done.
	 */
	async settleDeletes(): Promise<void> {
		for (const view of this.opts.jobs.list({ kind: "stack.delete" })) {
			if (!view.target) continue;
			const row = this.store.byName(view.target);
			if (!row || row.createdAt > view.createdAt) continue;
			// the job of an app on one computer says nothing about an app of that name on another
			const job = this.opts.jobs.row(view.id);
			const params = job?.params as { stackId?: string } | undefined;
			if (
				(job?.box ?? "local") !== boxOf(row) ||
				(job?.box && params?.stackId !== row.id)
			)
				continue;
			if (view.state === "succeeded")
				// the row stays for the next start; what else the start settles goes on
				await this.finalizeDelete(row.name, view.id).catch((error) =>
					this.opts.onError?.(error),
				);
			else if (
				job?.box &&
				(view.state === "running" || view.state === "queued")
			)
				this.watchDelete(row, view.id);
		}
	}

	// ---- deploy ----

	/** After a deploy has succeeded (3.8 puts the gateway routes in place). Hooks must be idempotent. */
	onDeployed(hook: DeployedHook): void {
		this.deployer.onDeployed(hook);
	}

	async deploy(input: DeployInput): Promise<DeployResultView> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"deploy",
			async () => {
				const row = this.require(input.name, input.id);
				return this.deployer.start(row, {
					trigger: "manual",
					acknowledge: input.acknowledge,
					...(input.shown ? { shown: input.shown } : {}),
					...(input.message ? { message: input.message } : {}),
					// G1-2 I-8: a git stack fetches its head in the job, a commit the owner has not seen. Whatever that
					// commit adds beyond what is deployed waits for the owner's approval of that commit (the token),
					// like Pull now, whatever codes the dialog acknowledged.
					...(row.source.kind === "git" ? { gateDetails: true } : {}),
				});
			},
		);
	}

	/** Deploys the files, the plain variables and the image digests of a revision that was deployed before. */
	async rollback(input: RollbackInput): Promise<DeployResultView> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"rollback",
			async () => {
				const row = this.require(input.name, input.id);
				const target = this.store.revision(row.id, input.rev);
				if (!target)
					throw new NeoError(
						"NOT_FOUND",
						`The stack ${input.name} has no revision ${input.rev}`,
					);
				// What the owner allowed for that revision is allowed again; anything else waits for them.
				return this.deployer.start(row, {
					trigger: "rollback",
					acknowledge: [],
					fromRev: input.rev,
				});
			},
		);
	}

	/** Deploys the revision that waited for the owner, with the flags the owner acknowledged now. */
	async approve(input: ApprovalInput): Promise<DeployResultView> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"deploy",
			async () => {
				const row = this.require(input.name);
				if (!row.approval)
					throw new NeoError("CONFLICT", "Nothing is waiting for approval");
				// A newer webhook may have replaced the revision the owner looked at: approve exactly that one.
				if (row.approval.token !== input.token)
					throw new NeoError(
						"CONFLICT",
						"A different revision is waiting for approval now; look at it first",
					);
				const again = row.approval.again;
				return this.deployer.start(row, {
					trigger: again?.rollback ? "rollback" : "approval",
					acknowledge: input.acknowledge,
					commit: row.approval.commit,
					approvalToken: row.approval.token,
					...(again ? { fromRev: again.fromRev } : {}),
				});
			},
		);
	}

	/** Sleep when idle (`sleep/service.ts`): what the stack views show of it. */
	sleepBadge?: (id: string) => Stack["sleep"];
	/**
	 * Sleep when idle learns of a start or stop somebody else asked for: it cancels a sleep or wake that runs, and the
	 * answer is called when the job ended.
	 */
	onPower?: (
		id: string,
		kind: "start" | "stop",
		by: "owner" | "automation",
	) => ((ok: boolean) => unknown) | undefined;

	async action(
		input: StackActionInput,
		by: "owner" | "automation" = "owner",
	): Promise<{ jobId: string }> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			input.action,
			async () => {
				const row = this.require(input.name, input.id);
				const started = await this.deployer.action(row, {
					action: input.action,
					...(input.service ? { service: input.service } : {}),
				});
				// one service of the stack is not the stack: sleep sees what the containers do. A stack on another box does not sleep.
				const ended =
					input.service || isElsewhere(row)
						? undefined
						: this.onPower?.(
								row.id,
								input.action === "stop" || input.action === "down"
									? "stop"
									: "start",
								by,
							);
				if (ended)
					void this.opts.jobs
						.ended(started.jobId)
						.then(() =>
							ended(this.opts.jobs.get(started.jobId)?.state === "succeeded"),
						)
						.catch((error) => this.opts.onError?.(error));
				return started;
			},
		);
	}

	/** Makes the containers of a stack again after Docker lost its layers: started, or only made for one that was off. */
	async makeAgain(
		name: string,
		recreate: "started" | "stopped",
	): Promise<{ jobId: string }> {
		return this.queue.run(`stack:${name}`, randomUUID(), "up", async () =>
			this.deployer.action(this.require(name), { action: "up" }, { recreate }),
		);
	}

	/** neod's own stop of a stack whose storage is gone: the owner's wish to have it running stays. */
	async stopForStorage(name: string): Promise<{ jobId: string }> {
		return this.queue.run(`stack:${name}`, randomUUID(), "stop", async () =>
			this.deployer.action(
				this.require(name),
				{ action: "stop" },
				{ keepWish: true },
			),
		);
	}

	/** Sleep when idle's own stop, start, pause and unpause: the same job as the owner's, without the owner's meaning. */
	async sleepAction(
		name: string,
		action: "stop" | "start" | "pause" | "unpause",
		opId: string,
	): Promise<{ jobId: string }> {
		return this.queue.run(`stack:${name}`, opId, action, async () => {
			const row = this.require(name);
			this.here(row, (box) => BOX_TEXT.later("Sleeping", box));
			return this.deployer.action(row, { action });
		});
	}

	/** An edit that is not deployed yet, or an automatic deploy that waits for the owner's approval. */
	async draftWaiting(name: string): Promise<boolean> {
		const row = this.require(name);
		if (row.approval !== null) return true;
		if (row.deployedRev === null) return false;
		const deployed = this.store.revision(row.id, row.deployedRev);
		const text = await this.composeText(row).catch((error) => {
			if (error instanceof StackFileRefused && !(error instanceof SilentFolder))
				return null;
			throw error;
		});
		return (
			deployed !== null &&
			text !== null &&
			deployed.composeSha256 !== sha256Hex(text)
		);
	}

	/** A webhook, a poll or an image update asks for a deploy (3.4, 3.19). */
	requestAutoDeploy(
		name: string,
		trigger: AutoTrigger,
	): Promise<"started" | "queued"> {
		this.here(this.require(name), BOX_TEXT.auto);
		return this.deployer.requestAuto(name, trigger);
	}

	/**
	 * Auto-update: redeploys the deployed revision (as an image update does) and tells which job and revision that is, so the
	 * run can wait for it and read how it ended. A busy stack is a CONFLICT (a run that is not wanted now is not queued), and
	 * a git stack is refused: its head commit cannot be held at the deployed revision.
	 */
	async deployImageUpdate(
		name: string,
	): Promise<{ jobId: string; rev: number }> {
		const row = this.require(name);
		this.here(row, BOX_TEXT.auto);
		if (row.source.kind === "git")
			throw new NeoError(
				"INVALID",
				`The stack ${name} follows a git branch; auto-update only notifies`,
			);
		if (row.deployedRev === null)
			throw new NeoError(
				"INVALID",
				`The stack ${name} has not been deployed yet; deploy it first`,
			);
		return this.deployer.start(row, {
			trigger: "image-update",
			acknowledge: [],
			fromRev: row.deployedRev,
		});
	}

	/** One revision of a stack, with its result and risks; null when there is none. */
	revision(name: string, rev: number): RevisionRow | null {
		const row = this.store.byName(name);
		return row ? this.store.revision(row.id, rev) : null;
	}

	/**
	 * Startup, after `start()` and `jobs.startup()`: the deletes and deploys whose job ended while neod was down, and the
	 * ones that still run are watched again.
	 */
	async settleAtStart(): Promise<void> {
		// the rows of the deploys first: a delete can wait for Docker (its hooks remove networks)
		const tellDeployed = this.deployer.settle();
		await this.settleDeletes();
		await tellDeployed();
		// after the revisions are settled (settling writes their note anew), and not waited for
		void this.putBackRollbacks();
	}

	/** The settings of a stack. They apply to the next deploy; nothing running is touched. */
	async updateSettings(input: StackSettingsInput): Promise<StackDetail> {
		const row = this.require(input.name, input.id);
		const patch = input.patch;
		if (patch.hooks && (patch.hooks.pre.trim() || patch.hooks.post.trim()))
			this.here(row, () =>
				BOX_TEXT.hooks(this.opts.boxes?.thisName() ?? "this server"),
			);
		if (patch.autoDeploy && patch.autoDeploy.mode !== "manual")
			this.here(row, BOX_TEXT.auto);
		if (patch.lanAccess) this.here(row, BOX_TEXT.lan);
		const next: StackPatch = {};
		if (patch.tags !== undefined) next.tags = patch.tags;
		if (patch.description !== undefined) next.description = patch.description;
		if (patch.autoDeploy !== undefined) next.autoDeploy = patch.autoDeploy;
		if (patch.restartPolicy !== undefined)
			next.restartPolicy = patch.restartPolicy;
		if (patch.hooks !== undefined) next.hooks = patch.hooks;
		if (patch.limits !== undefined) next.limits = patch.limits;
		if (patch.lanAccess !== undefined) next.lanAccess = patch.lanAccess;
		if (patch.branch !== undefined || patch.composePath !== undefined) {
			if (row.source.kind !== "git")
				throw new NeoError(
					"INVALID",
					"Only a git stack has a branch and a compose path",
				);
			next.source = {
				...row.source,
				...(patch.branch !== undefined ? { branch: patch.branch } : {}),
				...(patch.composePath !== undefined
					? { composePath: patch.composePath }
					: {}),
			};
		}
		this.store.update(row.id, next, this.opts.clock());
		this.analysed.delete(row.id);
		this.touch(row.name);
		for (const hook of this.settingsHooks) {
			try {
				await hook(row.id, patch);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
		const detail = await this.get(row.name);
		if (!detail)
			throw new NeoError("NOT_FOUND", `The stack ${input.name} does not exist`);
		return detail;
	}

	/** Called after a stack was detached from git (the git module removes the key, the webhook and the polling state). */
	onDetached(
		hook: (stack: StackRow) => string[] | void | Promise<string[] | void>,
	): void {
		this.detachedHooks.push(hook);
	}
	private readonly detachedHooks: ((
		stack: StackRow,
	) => string[] | void | Promise<string[] | void>)[] = [];

	/**
	 * Detach from git: the stack becomes a directory stack over the files its checkout left in the project folder. Nothing
	 * is deployed, restarted or removed on the host: the revisions, the variables, the deployed revision and the containers
	 * stay as they are, and the repository is never contacted. What goes is what only a git source needs: the deploy key,
	 * the webhook (id and secret), the polling and neo's git directory (`onDetached`).
	 */
	async detachFromGit(input: DetachGitInput): Promise<DetachGitResult> {
		return this.queue.run(
			`stack:${input.name}`,
			input.opId,
			"deploy",
			async () => {
				const row = this.require(input.name);
				if (row.source.kind !== "git")
					throw new NeoError("INVALID", `${row.name} is not a git stack`);
				const active = this.busyByName().get(row.name);
				if (active) throw new NeoError("CONFLICT", busyText(active.op));
				// A directory stack runs Compose in the folder of its compose file. A git stack runs it in the root of the
				// checkout whatever its compose path: only a file at the root keeps the project directory (and with it every
				// relative path of the running containers) as it is.
				const composeFile = ComposeFileName.safeParse(row.source.composePath);
				if (!composeFile.success)
					throw new NeoError(
						"INVALID",
						`The compose file is ${row.source.composePath}. A directory stack needs it at the top of the folder as compose.yaml, compose.yml, docker-compose.yaml or docker-compose.yml, so detaching would change where the running containers' relative paths point. Move the file in the repository first.`,
					);
				const layout = this.layoutOf(row);
				await mustAnswer([layout.composeFile]);
				if (!existsSync(layout.composeFile))
					throw new NeoError(
						"INVALID",
						"There is no checkout to keep yet. Deploy the stack once, then detach it.",
					);
				const next: StackSource = {
					kind: "directory",
					path: layout.projectDir,
					composeFile: composeFile.data,
				};
				this.store.update(
					row.id,
					{
						source: next,
						// Polling and webhooks are git's; a pending approval names a commit that no longer exists for the stack.
						autoDeploy: { ...row.autoDeploy, mode: "manual" },
						approval: null,
					},
					this.opts.clock(),
				);
				this.analysed.delete(row.id);
				const warnings: string[] = [];
				for (const hook of this.detachedHooks) {
					try {
						warnings.push(...((await hook(row)) ?? []));
					} catch (error) {
						this.opts.onError?.(error);
						warnings.push(
							"Part of the clean-up did not finish; what it was about to remove is no longer used.",
						);
					}
				}
				this.touch(row.name);
				const detail = await this.get(row.name);
				if (!detail)
					throw new NeoError(
						"NOT_FOUND",
						`The stack ${input.name} does not exist`,
					);
				return { ...detail, warnings };
			},
		);
	}

	// ---- paths ----

	async browse(dir: string): Promise<PathEntry[]> {
		return browsePaths(dir);
	}
}

function failedCheck(error: unknown): ComposeCheck {
	const raw = error instanceof Error ? error.message : String(error);
	const first =
		raw.split("\n").find((l) => l.trim() !== "") ?? "invalid compose file";
	const line = /\bline (\d+)\b/.exec(first)?.[1];
	// a sentence of the limit on what Compose may open is shown whole: its end says what to do
	const refused = isWallError(error);
	const issue: ComposeIssue = {
		severity: "error",
		code: refused
			? "refused-path"
			: /required variable|variable is missing|is not set/i.test(first)
				? "variable"
				: "syntax",
		service: null,
		message: refused ? first : first.slice(0, 300),
		line: line && !refused ? Number(line) : null,
	};
	return { ok: false, issues: [issue], services: [], variables: [], risks: [] };
}

/** A new stack is checked in a private folder; its paths are shown under the folder the stack will get. */
function rewriteWork(
	check: ComposeCheck,
	work: string,
	intended: string | null,
): ComposeCheck {
	if (!intended) return check;
	const swap = (text: string) => text.split(work).join(intended);
	return {
		...check,
		issues: check.issues.map((i) => ({ ...i, message: swap(i.message) })),
		services: check.services.map((s) => ({
			...s,
			mounts: s.mounts.map((m) => ({
				...m,
				source: m.source === null ? null : swap(m.source),
			})),
		})),
	};
}
