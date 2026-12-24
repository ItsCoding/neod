import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ContainerRecord, DockerDriver } from "@neo/host";
import {
	type ICloudAccountConfig,
	ICloudDestination,
	type ICloudImmich,
	type ICloudMoveInput,
	type ICloudMoveLeg,
	type ICloudMovePreview,
	ICloudMoveStartInput,
	type ICloudMoveState,
	type ICloudMoveUndo,
	type ICloudMoveWaiting,
	ICloudSettings,
	ICloudTarget,
	type JobView,
	type NasMount,
	type NasPanel,
	NeoError,
	type RiskCode,
	resolveICloudSettings,
	runsAsLogin,
	type StackName,
	shareLabel,
	splitRiskKey,
	storedICloudSettings,
	targetsOverlap,
	targetsProblem,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import {
	defineJob,
	type JobContext,
	type JobService,
} from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { StackService } from "../../stacks/service.js";
import {
	clearJournal,
	crossDevice,
	type Fingerprint,
	type FolderEnd,
	fingerprint,
	forgetOld,
	type MoveDeps,
	MoveFailed,
	type MovePlan,
	type MoveRun,
	type Piece,
	planMove,
	putBack,
	readNasPanels,
	recordOld,
	runMove,
	samePlace,
	setAside,
	suggestPanel,
	type Transform,
	type TreeReader,
	writeNasPanel,
} from "../../storage/move-folder.js";
import type { StorageService } from "../../storage/service.js";
import type { ICloudAccount } from "./account.js";
import { assertICloudFree } from "./driver.js";
import { ensureICloudImage } from "./image.js";
import { immichEndpoint, importPathOf } from "./immich.js";
import {
	planStack,
	type StackLook,
	type VolumeChange,
} from "./immich-stack.js";
import { ICLOUD_LABEL } from "./jobs.js";
import { destinationPath, type PathDeps, targetPlace } from "./paths.js";
import type { RunFolderDeps } from "./run-folders.js";

// "Move..." for the folders of the iCloud archive (docs/icloud-backup.md). One job `icloud.move`:
//
//   check the folders -> copy and check (or: the owner moves them in the NAS panel and neod checks the new place) -> Immich's stack
//   -> switch the stored folders -> set the old folder aside (`_old-<date>-<name>`, kept 14 days, never deleted here)
//
// Nothing is switched before the new folder is checked, and a mismatch switches nothing. A stopped move goes on where it was. One undo
// brings the settings (and the stack) back and gives the old folder its name; the new copy is left where it is.

/** The part of the stacks service the move uses. */
export interface StackOps {
	look(name: string): Promise<(StackLook & { sha256: string | null }) | null>;
	save(name: string, text: string, baseSha256: string): Promise<void>;
	/**
	 * `acknowledge`: the findings the owner agreed to (by code); a bind of the home folder is one ("uses your home folder").
	 * The agreement is about `folder` alone: whatever else the file is new in waits for the owner.
	 */
	deploy(
		name: string,
		acknowledge?: RiskCode[],
		folder?: string,
	): Promise<{ jobId: string }>;
	rollback(name: string, rev: number): Promise<{ jobId: string }>;
}

export interface MoverDeps {
	db: Db;
	clock: () => number;
	account: ICloudAccount;
	jobs: Pick<
		JobService,
		"start" | "activeParams" | "watch" | "get" | "register"
	>;
	paths: PathDeps;
	folders: RunFolderDeps;
	docker: Pick<
		DockerDriver,
		"containers" | "images" | "buildImage" | "runOnce"
	>;
	storage?: Pick<StorageService, "list"> | undefined;
	stacks?: StackOps | undefined;
	moveDeps: MoveDeps;
	/** How a folder on a share is read for the fingerprint of a folder the owner moves in the NAS panel. */
	reader: TreeReader;
	/** Where the journals of moves are kept (`/var/lib/neo/storage-move`). */
	journalRoot: string;
	/** Makes the folder of a target and looks that it is fit to be written (a share's through a job, the home folder's as the login user). */
	prepare: (target: ICloudTarget) => Promise<void>;
	/** `YYYYMMDD` of today in the host's zone. */
	today: () => string;
	/**
	 * Google Photos has folders chosen: its report and repair read the iCloud archive of an account that keeps everything in one
	 * folder, and cannot read the separate Drive and Photos folders yet. Absent: no Takeout.
	 */
	takeoutReadsArchive?: () => boolean;
	/** The worker's build folder; the shipped one by default. */
	context?: string;
}

// ---- what is kept ----

const KEY = "storage.move.icloud";
const End = z.object({
	kind: z.enum(["home", "share", "local"]),
	path: z.string(),
	owner: z.enum(["login", "neo"]),
	host: z.string().optional(),
	share: z.string().nullable().optional(),
});
const Before = z.object({
	files: z.number(),
	bytes: z.number(),
	sample: z.array(
		z.object({ rel: z.string(), size: z.number(), sha256: z.string() }),
	),
	resticCheck: z.enum(["passed", "failed"]).nullable(),
	at: z.number(),
});
/** A move in the NAS panel that waits: what the folders held before, and whether the owner said they are moved. */
const Pending = z.object({
	legs: z.array(
		z.object({
			part: z.enum(["drive", "photos"]),
			from: z.string(),
			to: z.string(),
			before: Before,
		}),
	),
	ack: z.boolean(),
	at: z.number(),
});
/** The folder fields of an account: what a move changes and an undo puts back. */
const Folders = z.object({
	legacy: ICloudDestination.nullable(),
	drive: ICloudTarget.nullable(),
	photos: ICloudTarget.nullable(),
});
type Folders = z.infer<typeof Folders>;
const foldersOf = (c: ICloudAccountConfig): Folders => ({
	legacy: c.legacy,
	drive: c.drive,
	photos: c.photos,
});
const Last = z.object({
	at: z.number(),
	how: z.enum(["neod", "panel"]),
	legs: z.array(
		z.object({
			part: z.enum(["drive", "photos"]),
			from: End,
			to: End,
			/** The name the old folder was given beside itself; null when it was one rename, or moved in the panel. */
			oldName: z.string().nullable(),
			mode: z.enum(["copy", "rename", "panel"]),
		}),
	),
	/** What was stored before: an undo writes back its email check and its folders, nothing else of it. */
	settings: z.unknown(),
	/**
	 * The folders as the move switched them. An undo is refused when the account's folders are not these any more (they were changed
	 * since, or the account is another one). Absent: a row written before this was kept; such an undo is refused too.
	 */
	after: Folders.optional(),
	parts: z
		.object({ drive: z.boolean().optional(), photos: z.boolean().optional() })
		.optional(),
	initialised: z.boolean(),
	stack: z.object({ name: z.string(), rev: z.number().nullable() }).nullable(),
	undone: z.boolean(),
});
/** Folders that were renamed by a move that is not done yet (the one-rename route): starting the move again goes on from the new place. */
const Half = z.array(z.object({ from: z.string(), to: z.string() }));
const Row = z.object({
	pending: Pending.nullable(),
	last: Last.nullable(),
	half: Half.nullable().optional(),
});
type Row = z.infer<typeof Row>;
type Pending = z.infer<typeof Pending>;
type Last = z.infer<typeof Last>;

const MOVING = "busy: the iCloud folders are being moved";
const text = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

interface Leg {
	part: "drive" | "photos";
	from: FolderEnd;
	to: FolderEnd;
	target: ICloudTarget;
	pieces: Piece[] | undefined;
	transforms: Transform[];
}

// What a legacy archive is cut into: Drive's files and versions, and what Photos held with `Hidden` and `Shared Albums` beside it. The
// lists are cut by their keys (`Drive/...` against the rest) and the account's marker is written where a folder of one part keeps it.
const DRIVE_PIECES: Piece[] = [
	{ src: "Drive", dst: "", optional: true },
	{ src: ".neo/versions/Drive", dst: ".neo/versions/Drive", optional: true },
];
const PHOTOS_PIECES: Piece[] = [
	{ src: "Photos", dst: "", optional: true },
	{ src: "Hidden", dst: "Hidden", optional: true },
	{ src: "Shared Albums", dst: "Shared Albums", optional: true },
	{
		src: ".neo/versions",
		dst: ".neo/versions",
		exclude: ["Drive"],
		optional: true,
	},
	{
		src: ".neo",
		dst: ".neo",
		exclude: ["tmp", "versions", "files.json", "skipped.json"],
		optional: true,
	},
];
const splitTransforms = (keep: "drive" | "photos"): Transform[] => [
	{ kind: "marker", from: ".neo-account", to: ".neo/account" },
	{ kind: "split-keys", from: ".neo/files.json", to: ".neo/files.json", keep },
	{
		kind: "split-paths",
		from: ".neo/skipped.json",
		to: ".neo/skipped.json",
		keep,
	},
];

interface StackLook2 {
	container: ContainerRecord;
	oldHost: string;
	newHost: string;
	change: ReturnType<typeof planStack>["change"];
	auto: VolumeChange | null;
}

/** What the move did to Immich's stack so far, so that a failure can put it back. */
interface StackState {
	/** The stack and the revision that was deployed before the move changed it. */
	undo: Last["stack"];
	/** The stack's file or deployment has been changed (by neod, or by the owner who said Done). */
	touched: boolean;
	/** neod changed it itself, so neod can roll it back. */
	auto: boolean;
}

const stackNote = {
	back: "Immich's stack was put back as it was.",
	failed: (why: string) =>
		`Immich's stack could not be rolled back (${why}). Roll it back on its page.`,
	noRevision:
		"Immich's stack was changed and had no earlier revision to go back to. Put its folder line back by hand.",
	byHand:
		"Immich's stack was changed by you and stays as it is. Put its folder line back.",
	stays:
		"Immich's stack was changed and stays as it is, because the folder is at its new place.",
	panelStays:
		"You moved the folder in the NAS panel, so Immich's stack stays on the new folder, where the pictures are. The old folder is not there any more and the stored folders are not switched yet. Start the move again to finish it.",
};

/** The error with what was done about the damage added to its text. A stop stays a stop. */
function withNotes(error: unknown, notes: string[]): unknown {
	if (notes.length === 0) return error;
	if (error instanceof MoveFailed)
		return error.code === "stopped"
			? error
			: new MoveFailed(error.code, `${error.message} ${notes.join(" ")}`);
	if (error instanceof NeoError)
		return new NeoError(error.code, `${error.message} ${notes.join(" ")}`);
	return error;
}

export class ICloudMover {
	private waiting: { kind: ICloudMoveWaiting; resolve(): void } | null = null;
	private phase: string | null = null;
	private error: string | null = null;
	/** What the last failed move did to put things back (said in its error). */
	private notes: string[] = [];
	/**
	 * A move is running, or a failed or stopped one is still putting back what it changed. A stop ends the job at once, but the run
	 * goes on a little longer; nothing else may start or undo meanwhile.
	 */
	private running = false;
	private panel: ICloudMoveState["panel"] = [];

	constructor(private readonly d: MoverDeps) {
		d.jobs.register(
			defineJob({
				kind: "icloud.move",
				params: ICloudMoveStartInput,
				// it needs the stacks service, the file service and the account of this process; a restart marks it interrupted and the move
				// goes on where it was when it is started again
				inProcess: true,
				steps: (p) => stepNames(p),
				target: () => null,
				stopTimeoutSec: 60,
				run: (ctx) => this.run(ctx),
			}) as never,
		);
	}

	private row(): Row {
		const stored = this.d.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const parsed = Row.safeParse(stored?.value);
		return parsed.success ? parsed.data : { pending: null, last: null };
	}

	private put(next: Row): void {
		const now = this.d.clock();
		this.d.db
			.insert(setting)
			.values({ key: KEY, value: next, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: next, updatedAt: now },
			})
			.run();
	}

	private need(): ICloudAccountConfig {
		const settings = this.d.account.settings();
		if (!settings) throw new NeoError("NOT_FOUND", "iCloud is not connected");
		return settings;
	}

	// ---- the folders of a move ----

	private async endOf(target: ICloudTarget): Promise<FolderEnd> {
		// a share that is not one of this panel's is no place to move to (the job mounts it before it writes)
		if (
			target.place === "share" &&
			this.d.storage &&
			!(await this.mounts()).some((m) => m.spec.name === target.share)
		)
			throw new NeoError("NOT_FOUND", `No NAS share named ${target.share}`);
		const place = await targetPlace(this.d.paths, target).catch(
			(error: unknown) => {
				throw new NeoError("INVALID", text(error));
			},
		);
		if (target.place === "home")
			return {
				kind: "home",
				path: place.path,
				host: place.host,
				owner: "login",
			};
		return {
			kind: "share",
			path: place.path,
			host: place.host,
			owner:
				target.share === this.d.folders.layout().homeShare ? "login" : "neo",
			share: target.share,
		};
	}

	private legacyEnd(settings: ICloudAccountConfig): FolderEnd {
		const legacy = settings.legacy as NonNullable<
			ICloudAccountConfig["legacy"]
		>;
		const path = destinationPath(this.d.paths.roots, legacy);
		if (legacy.share === null) return { kind: "local", path, owner: "neo" };
		return {
			kind: "share",
			path,
			owner:
				legacy.share === this.d.folders.layout().homeShare ? "login" : "neo",
			share: legacy.share,
		};
	}

	/** What moves where, checked against what the account is and against each other. */
	private async legsOf(input: ICloudMoveInput): Promise<Leg[]> {
		const settings = this.need();
		const wrong = (message: string) => new NeoError("INVALID", message);
		if (input.part === "split") {
			if (!settings.legacy)
				throw wrong(
					"This account has a folder for Drive and one for Photos already.",
				);
			// Takeout's report and repair read the one folder only (until the photo sources read the new ones): cutting it now would
			// leave them with "no iCloud archive"
			if (this.d.takeoutReadsArchive?.())
				throw wrong(
					"Google Photos still reads this folder: its report and repair cannot read separate Drive and Photos folders yet. Remove the Google Photos folders in Backups first, or wait until it can. Nothing was changed.",
				);
			const problem = targetsProblem({
				drive: input.drive ?? null,
				photos: input.photos ?? null,
				content: settings.content,
			});
			if (problem) throw wrong(problem);
			const root = this.legacyEnd(settings);
			if (!(await this.d.moveDeps.info(root, "")))
				throw wrong("The folder of the archive is not there.");
			const legs: Leg[] = [];
			if (input.drive)
				legs.push({
					part: "drive",
					from: root,
					to: await this.endOf(input.drive),
					target: input.drive,
					pieces: DRIVE_PIECES,
					transforms: splitTransforms("drive"),
				});
			if (input.photos)
				legs.push({
					part: "photos",
					from: root,
					to: await this.endOf(input.photos),
					target: input.photos,
					pieces: PHOTOS_PIECES,
					transforms: splitTransforms("photos"),
				});
			return legs;
		}
		if (settings.legacy)
			throw wrong(
				"This account keeps everything in one folder. Cut it into Drive and Photos first.",
			);
		const part = input.part;
		const old = settings[part];
		const target = input[part];
		if (!old)
			throw wrong(
				`${part === "drive" ? "Drive" : "Photos"} is not saved in this account.`,
			);
		if (!target) throw wrong("Give the new folder.");
		if (targetsOverlap(old, target))
			throw wrong("The new folder cannot be the old one, in it, or around it.");
		const other = settings[part === "drive" ? "photos" : "drive"];
		if (other && targetsOverlap(other, target))
			throw wrong(
				"Drive and Photos need folders of their own, apart from each other.",
			);
		return [
			{
				part,
				from: await this.endOf(old),
				to: await this.endOf(target),
				target,
				pieces: undefined,
				transforms: [],
			},
		];
	}

	private plan(leg: Leg, noRename = false): Promise<MovePlan> {
		return planMove({
			from: leg.from,
			to: leg.to,
			deps: this.d.moveDeps,
			...(noRename ? { noRename } : {}),
			...(leg.pieces ? { pieces: leg.pieces, transforms: leg.transforms } : {}),
		});
	}

	private async mounts(): Promise<NasMount[]> {
		return ((await this.d.storage?.list()) ?? []).filter((m) => !m.foreign);
	}

	private mountOf(
		end: FolderEnd,
		mounts: readonly NasMount[],
	): NasMount | null {
		return end.kind === "share"
			? (mounts.find((m) => m.spec.name === end.share) ?? null)
			: null;
	}

	// ---- Immich ----

	/** What the move does to Immich's stack; null when Immich is not chosen, not running here, or Photos do not move. */
	private async immichStack(
		settings: ICloudAccountConfig,
		photos: Leg | undefined,
	): Promise<StackLook2 | null> {
		if (!settings.immich || !photos) return null;
		const container = (await this.d.docker.containers({ all: true })).find(
			(c) => c.name === settings.immich?.container,
		);
		if (!container) return null;
		// where Docker mounts the pictures: the legacy folder's `Photos`, or the folder for Photos itself
		const fromHost = photos.from.host ?? photos.from.path;
		const oldHost = settings.legacy ? join(fromHost, "Photos") : fromHost;
		const newHost = photos.to.host ?? photos.to.path;
		const look = container.project
			? ((await this.d.stacks?.look(container.project)) ?? null)
			: null;
		return {
			container,
			oldHost,
			newHost,
			...planStack({ container, oldHost, newHost, stack: look }),
		};
	}

	// ---- preview ----

	async preview(input: ICloudMoveInput): Promise<ICloudMovePreview> {
		const settings = this.need();
		const legs = await this.legsOf(input);
		const plans = await Promise.all(legs.map((leg) => this.plan(leg)));
		const mounts = await this.mounts();
		const panels = readNasPanels(this.d.db);
		const split = input.part === "split";
		const suggest =
			!split &&
			plans.every((plan) =>
				suggestPanel(plan, {
					fromShare: this.mountOf(plan.from, mounts),
					toShare: this.mountOf(plan.to, mounts),
					panels,
				}),
			);
		const layout = this.d.folders.layout();
		// what the owner looks for in the panel: the share as it is called there, and the folder in it
		const nasSide = (end: FolderEnd) => {
			const mount = this.mountOf(end, mounts);
			if (!mount) return end.path;
			const root = `${join(this.d.paths.roots.shares, mount.spec.name)}/`;
			const rest = end.path.startsWith(root) ? end.path.slice(root.length) : "";
			return `${shareLabel(layout, mount.spec.name)}/${rest}`;
		};
		// the NAS has to be told once what it is; until then the panel is not suggested
		let unknown: string | null = null;
		if (!split)
			for (const plan of plans) {
				const a = this.mountOf(plan.from, mounts);
				const b = this.mountOf(plan.to, mounts);
				if (!a || !b) continue;
				const server = a.spec.server.toLowerCase();
				if (
					server === b.spec.server.toLowerCase() &&
					panels[server] === undefined &&
					(plan.bytes > 5_000_000_000 || a.spec.name !== b.spec.name)
				)
					unknown = server;
			}
		const stack = await this.immichStack(
			settings,
			legs.find((l) => l.part === "photos"),
		);
		const notes: string[] = [];
		if (this.d.jobs.activeParams("icloud.sync").length > 0)
			notes.push(
				"iCloud is copying now. A move starts only when that run has ended.",
			);
		if (plans.some((p) => p.resume))
			notes.push(
				"A move of these folders was stopped before. It goes on where it was.",
			);
		const writer = this.writerOf(settings, input);
		if (plans.some((p) => !p.sameFs && p.from.owner !== writer))
			notes.push(
				`The files are written as the owner of the new folder (${writer === "login" ? "you" : "neod"}). If that user cannot read the old folder, the move stops before it copies a file and the old folder stays as it is.${
					writer === "login"
						? ""
						: " A folder in your home folder is usually closed to neod; then move it by hand."
				}`,
			);
		if (
			settings.immich &&
			legs.some((l) => l.part === "photos" && l.to.owner === "login")
		)
			notes.push(
				"The new Photos folder belongs to you and is closed to others. Immich must run as you, or in your group, to read it.",
			);
		if (
			stack?.change &&
			stack.change.mode !== "none" &&
			legs.some((l) => l.part === "photos" && l.to.kind === "home")
		)
			notes.push(
				"Immich's stack will bind a folder in your home folder. The stack's check lists that as \"uses your home folder\", and starting the move confirms it for this one change. The folder must stay a plain folder of yours: no link, no dot folder.",
			);
		if (settings.immich && !stack)
			notes.push(
				"Immich is not running here, so its folder is not changed. Change it when it runs again.",
			);
		return {
			legs: legs.map((leg, i) => {
				const plan = plans[i] as MovePlan;
				return {
					part: leg.part,
					from: plan.from.path,
					to: plan.to.path,
					files: plan.files,
					bytes: plan.bytes,
					freeBytes: plan.freeBytes,
					sameFs: plan.sameFs,
					resume: plan.resume,
				} satisfies ICloudMoveLeg;
			}),
			split,
			suggestPanel: suggest,
			panel: suggest
				? legs.map((leg, i) => ({
						part: leg.part,
						from: nasSide((plans[i] as MovePlan).from),
						to: nasSide((plans[i] as MovePlan).to),
					}))
				: [],
			unknownPanelServer: unknown,
			stack: stack?.change ?? null,
			notes,
		};
	}

	/** What the owner says a NAS is (once per server). */
	setPanel(server: string, kind: NasPanel): void {
		writeNasPanel(this.d.db, server, kind, this.d.clock());
	}

	// ---- starting ----

	async start(input: ICloudMoveStartInput): Promise<{ jobId: string }> {
		const parsed = ICloudMoveStartInput.parse(input);
		const settings = this.need();
		if (this.d.jobs.activeParams("icloud.move").length > 0 || this.running)
			throw new NeoError("CONFLICT", MOVING);
		const legs = await this.legsOf(parsed);
		assertICloudFree(
			this.d.jobs,
			legs.flatMap((l) => [l.from.path, l.to.path]),
		);
		// a move in the panel that was started before has no old folder to look at any more (the owner moved it): its fingerprint is
		// what it is checked against
		const resumed = parsed.how === "panel" ? this.pendingFor(legs) : null;
		// a folder that an earlier try renamed (the one-rename route) is at its new place: there is no old folder to look at
		const renamed =
			parsed.how === "panel"
				? []
				: await Promise.all(legs.map((leg) => this.renamedAlready(leg)));
		const plans: Pick<MovePlan, "from" | "to" | "bytes">[] = resumed
			? legs.map((leg, i) => ({
					from: leg.from,
					to: leg.to,
					bytes: resumed.legs[i]?.before.bytes ?? 0,
				}))
			: await Promise.all(
					legs.map((leg, i) =>
						renamed[i]
							? { from: leg.from, to: leg.to, bytes: 0 }
							: this.plan(leg),
					),
				);
		const stack = await this.immichStack(
			settings,
			legs.find((l) => l.part === "photos"),
		);
		if (stack?.change && !parsed.confirmStack)
			throw new NeoError(
				"INVALID",
				"Look at the change of Immich's stack and agree to it first.",
			);
		if (parsed.how === "panel") {
			const mounts = await this.mounts();
			const panels = readNasPanels(this.d.db);
			const fine =
				parsed.part !== "split" &&
				plans.every((plan) =>
					suggestPanel(plan, {
						fromShare: this.mountOf(plan.from, mounts),
						toShare: this.mountOf(plan.to, mounts),
						panels,
					}),
				);
			if (!fine)
				throw new NeoError(
					"INVALID",
					"The NAS panel is not an option for these folders. Let neod copy them.",
				);
		}
		this.error = null;
		const job = await this.d.jobs.start("icloud.move", parsed);
		return { jobId: job.id };
	}

	/** What an earlier try of this move renamed and has not finished (the one-rename route). */
	private half(): { from: string; to: string }[] {
		return this.row().half ?? [];
	}

	private setHalf(next: { from: string; to: string }[]): void {
		this.put({ ...this.row(), half: next.length > 0 ? next : null });
	}

	/** An earlier try renamed the folder and did not switch: the old folder is gone and the new one is there. */
	private async renamedAlready(leg: Leg): Promise<boolean> {
		if (
			!this.half().some((h) => h.from === leg.from.path && h.to === leg.to.path)
		)
			return false;
		return (
			(await this.d.moveDeps.info(leg.from, "")) === null &&
			(await this.d.moveDeps.info(leg.to, "")) !== null
		);
	}

	/** The move in the NAS panel that waits, when it is about these folders. */
	private pendingFor(legs: Leg[]): Pending | null {
		const pending = this.row().pending;
		return pending !== null &&
			pending.legs.length === legs.length &&
			pending.legs.every(
				(p, i) => p.from === legs[i]?.from.path && p.to === legs[i]?.to.path,
			)
			? pending
			: null;
	}

	/** The owner moved the folders in the NAS panel. Kept, so that a restart of neod does not lose it. */
	panelDone(): void {
		const row = this.row();
		if (!row.pending)
			throw new NeoError("CONFLICT", "No move is waiting for the NAS panel.");
		this.put({ ...row, pending: { ...row.pending, ack: true } });
		if (this.waiting?.kind === "panel") this.waiting.resolve();
	}

	/** The owner changed Immich's stack by hand and deployed it. */
	stackDone(): void {
		if (this.waiting?.kind !== "stack")
			throw new NeoError("CONFLICT", "No move is waiting for Immich's stack.");
		this.waiting.resolve();
	}

	// ---- state ----

	state(): ICloudMoveState {
		const active = this.d.jobs.activeParams("icloud.move")[0];
		return {
			jobId: active?.id ?? null,
			phase: active ? this.phase : null,
			waiting: active ? (this.waiting?.kind ?? null) : null,
			panel: active ? this.panel : [],
			error: this.error,
			undo: undoOf(this.row().last),
		};
	}

	private wait(kind: ICloudMoveWaiting, signal: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			const stop = () => {
				this.waiting = null;
				reject(new MoveFailed("stopped"));
			};
			if (signal.aborted) return stop();
			signal.addEventListener("abort", stop, { once: true });
			this.waiting = {
				kind,
				resolve: () => {
					signal.removeEventListener("abort", stop);
					this.waiting = null;
					resolve();
				},
			};
		});
	}

	// ---- the job ----

	/**
	 * Who owns what is written: whoever the account's worker will be after the move. The worker is the login user when any of the
	 * account's folders is theirs, else neo, and it has to read and update what the move wrote.
	 */
	private writerOf(
		settings: ICloudAccountConfig,
		input: ICloudMoveInput,
	): "login" | "neo" {
		const after = switched(settings, input);
		return runsAsLogin(
			{ drive: after.drive, photos: after.photos },
			this.d.folders.layout(),
		)
			? "login"
			: "neo";
	}

	/** Who the container is: the login user (and the group `neo-stacks`, which shares the journal folder) when a folder is theirs. */
	private async who(ends: FolderEnd[]): Promise<MoveRun["who"]> {
		if (!ends.some((end) => end.owner === "login")) return null;
		const login = this.d.paths.home
			? await this.d.paths.home.targets.home()
			: null;
		const gid = await this.d.folders.stacksGid();
		const ok = (n: number | null | undefined): n is number =>
			typeof n === "number" && Number.isInteger(n) && n > 0 && n < 2 ** 31;
		if (!ok(login?.uid) || !ok(login?.gid) || !ok(gid))
			throw new NeoError(
				"UNAVAILABLE",
				"The login user or the group neo-stacks is not known on this host. Run the installer again.",
			);
		return { user: `${login.uid}:${login.gid}`, groupAdd: [gid] };
	}

	private async moveRun(
		ctx: JobContext<ICloudMoveStartInput>,
		image: string,
		ends: FolderEnd[],
		signal = ctx.signal,
	): Promise<MoveRun> {
		return {
			docker: this.d.docker,
			image,
			journalRoot: this.d.journalRoot,
			who: await this.who(ends),
			neoUser: this.d.folders.neoUser,
			labels: { [ICLOUD_LABEL]: "1", "dev.neo.job": ctx.id },
			name: `neo-move-${ctx.id}`,
			signal,
			today: this.d.today,
			onProgress: (p) => {
				const percent =
					p.totalBytes > 0
						? Math.min(99, Math.floor((p.bytes / p.totalBytes) * 100))
						: null;
				ctx.progress(
					percent,
					p.phase === "survey"
						? `Counting ${p.total} files`
						: `${p.files} of ${p.total} files copied`,
				);
			},
		};
	}

	private async imageFor(ctx: {
		signal: AbortSignal;
		log(line: string): void;
	}): Promise<string> {
		return ensureICloudImage(
			this.d.docker,
			{
				get: () => this.d.account.trustedImage(),
				set: (v) => this.d.account.trustImage(v),
			},
			{
				onLine: (line) => ctx.log(line),
				signal: ctx.signal,
				...(this.d.context ? { context: this.d.context } : {}),
			},
		).catch((error: unknown) => {
			if (ctx.signal.aborted) throw error;
			ctx.log(text(error));
			throw new NeoError(
				"UNAVAILABLE",
				"The iCloud worker image is missing; install again or run the installer (stage 72).",
			);
		});
	}

	private async run(
		ctx: JobContext<ICloudMoveStartInput>,
	): Promise<Record<string, unknown>> {
		const input = ctx.params;
		this.notes = [];
		const names = stepNames(input);
		const at = (name: string) => names.findIndex((n) => n.startsWith(name));
		let current = -1;
		const go = (name: string, phase: string) => {
			if (current >= 0) ctx.step(current, "done");
			current = at(name);
			this.phase = phase;
			this.error = null;
			ctx.progress(null, phase);
			ctx.step(current, "running");
		};
		this.running = true;
		try {
			go("Check", "Check the folders");
			// one iCloud job at a time: a copy or a test may not run while the folders move
			if (
				["icloud.sync", "icloud.test"].some(
					(kind) => this.d.jobs.activeParams(kind as "icloud.sync").length > 0,
				)
			)
				throw new NeoError(
					"CONFLICT",
					"Stop the running iCloud job first (or wait until it has ended)",
				);
			const settings = this.need();
			const legs = await this.legsOf(input);
			const image = await this.imageFor(ctx);

			const results: { leg: Leg; mode: "copy" | "rename" | "panel" }[] = [];
			const stackState: StackState = {
				undo: null,
				touched: false,
				auto: false,
			};
			const writer = this.writerOf(settings, input);
			let kept: Last["legs"];
			let last: Last;
			let committed = false;
			// Everything up to the switch can fail. A folder that was renamed (the one-rename route) goes back under its name and a
			// stack that was changed goes back to what was deployed, so that the stored folders and the folders on disk agree again.
			try {
				if (input.how === "panel") {
					go("Move in", "Waiting for the move in the NAS panel");
					await this.panelRoute(ctx, legs);
					for (const leg of legs) results.push({ leg, mode: "panel" });
				} else {
					go("Copy", "Copy and check");
					for (const leg of legs) {
						if (await this.renamedAlready(leg)) {
							results.push({ leg, mode: "rename" });
							continue;
						}
						let plan = await this.plan(leg);
						await this.d.prepare(leg.target);
						// the files belong to whoever runs the worker after the move; a rename keeps the owner, so it is only for
						// folders of one owner (`planMove`)
						const ownedBy = (p: MovePlan) =>
							p.sameFs ? [p.from] : [{ ...p.to, owner: writer }];
						if (plan.sameFs)
							this.setHalf([
								...this.half(),
								{ from: leg.from.path, to: leg.to.path },
							]);
						try {
							await runMove(
								plan,
								await this.moveRun(ctx, image, ownedBy(plan)),
							);
						} catch (error) {
							const renamed = plan.sameFs;
							// a rename that did not happen leaves nothing to resume
							if (renamed && (await this.d.moveDeps.info(leg.from, "")))
								this.dropHalf(leg);
							if (!(renamed && crossDevice(error))) throw error;
							// two mounts of one file system: the rename cannot cross them, so the folder is copied (and checked) instead
							plan = await this.plan(leg, true);
							await runMove(
								plan,
								await this.moveRun(ctx, image, ownedBy(plan)),
							);
						}
						results.push({ leg, mode: plan.sameFs ? "rename" : "copy" });
					}
				}

				// Immich reads the new folder: its stack mounts it, and its library imports it
				if (input.confirmStack) {
					go("Change", "Change Immich's stack");
					await this.changeStack(
						ctx,
						settings,
						legs.find((l) => l.part === "photos"),
						image,
						stackState,
					);
				}

				// switch what is stored: only now, and only what was checked. What the owner changed in the settings meanwhile (the
				// schedule, the choice of Immich) is kept, and what the undo writes back is what stood here.
				go("Switch", "Switch the folders");
				const now = this.need();
				const before = {
					settings: storedICloudSettings(now),
					state: this.d.account.state(),
				};
				this.d.account.save(switched(now, input), "");
				committed = true;
				this.d.account.patch({
					lastTest: null,
					...(input.part === "split"
						? {
								initialised: false,
								// the marker came with the files, unless the archive was never started
								parts: {
									drive: before.state.initialised && now.content.drive,
									photos: before.state.initialised && now.content.photos,
								},
							}
						: {}),
				});

				// What is needed to undo it is kept as soon as the folders are switched, before the old folder is touched.
				kept = results.map(({ leg, mode }) => ({
					part: leg.part,
					from: leg.from,
					to: leg.to,
					oldName: null,
					mode,
				}));
				last = {
					at: this.d.clock(),
					how: input.how,
					legs: kept,
					settings: before.settings,
					// as the store reads them back, so that the undo compares like with like
					after: foldersOf(this.need()),
					...(before.state.parts ? { parts: before.state.parts } : {}),
					initialised: before.state.initialised,
					stack: stackState.undo,
					undone: false,
				};
				this.put({ pending: null, last, half: null });
			} catch (error) {
				// once the settings are switched the move is done, whatever else fails
				if (committed) throw error;
				const notes = await this.compensate(image, ctx, results, stackState);
				this.notes = notes;
				throw withNotes(error, notes);
			}

			// The old folder stays, beside itself, under a new name (once for a folder that two parts were cut from). That it cannot
			// be renamed does not undo the move: the folders are switched and checked; it is said, and the old folder keeps its name.
			if (input.how !== "panel") go("Set", "Set the old folder aside");
			let asideProblem: string | null = null;
			const named = new Map<string, string>();
			for (const [i, { leg, mode }] of results.entries()) {
				if (mode === "copy") {
					let oldName = named.get(leg.from.path) ?? null;
					if (oldName === null) {
						try {
							const aside = await setAside(
								leg.from,
								await this.moveRun(
									ctx,
									image,
									[leg.from],
									new AbortController().signal,
								),
							);
							oldName = aside.oldName;
							named.set(leg.from.path, oldName);
							recordOld(this.d.db, {
								path: aside.oldPath,
								at: this.d.clock(),
								by: "icloud-move",
							});
						} catch (error) {
							asideProblem = `The folders are switched, but the old folder could not be renamed: ${text(error)}`;
						}
					}
					(last.legs[i] as Last["legs"][number]).oldName = oldName;
					this.put({ pending: null, last });
				}
				if (mode !== "panel")
					await clearJournal(this.d.journalRoot, leg.from, leg.to);
			}
			ctx.step(current, "done");
			this.phase = null;
			this.error = asideProblem;
			return { moved: kept.length };
		} catch (error) {
			if (current >= 0) ctx.step(current, "failed");
			// a stop keeps its own text; the notes of what was put back are added to it (they are in the text of any other failure)
			this.error =
				error instanceof MoveFailed && error.code === "stopped"
					? [
							"The move was stopped. Start it again to go on where it was.",
							...this.notes,
						].join(" ")
					: text(error).slice(0, 900);
			this.phase = null;
			throw error;
		} finally {
			this.waiting = null;
			this.panel = [];
			this.running = false;
		}
	}

	private dropHalf(leg: Leg): void {
		this.setHalf(
			this.half().filter(
				(h) => !(h.from === leg.from.path && h.to === leg.to.path),
			),
		);
	}

	/** One rename back: the folder at its new place gets its old name. A run of its own that a stop does not reach. */
	private async renameBack(
		ctx: JobContext<ICloudMoveStartInput>,
		image: string,
		leg: Leg,
	): Promise<void> {
		const plan: MovePlan = {
			from: leg.to,
			to: leg.from,
			sameFs: true,
			files: 0,
			bytes: 0,
			freeBytes: 0,
			pieces: [{ src: "", dst: "" }],
			transforms: [],
			resume: false,
		};
		await runMove(
			plan,
			await this.moveRun(ctx, image, [leg.from], new AbortController().signal),
		);
	}

	/**
	 * A move failed before the settings were switched. Puts back what it changed, in the order that keeps Docker from making a folder
	 * of its own: first a renamed folder gets its name back, then the stack goes back to what was deployed. Says what it did (and what
	 * it could not do), so the owner is never told that nothing happened when something did.
	 */
	private async compensate(
		image: string,
		ctx: JobContext<ICloudMoveStartInput>,
		results: { leg: Leg; mode: "copy" | "rename" | "panel" }[],
		st: StackState,
	): Promise<string[]> {
		const notes: string[] = [];
		let folderBack = true;
		for (const { leg, mode } of results) {
			if (mode !== "rename") continue;
			try {
				await this.renameBack(ctx, image, leg);
				this.dropHalf(leg);
				notes.push("The folder was put back under its old name.");
			} catch (error) {
				folderBack = false;
				notes.push(
					`The folder could not be put back under its old name (${text(error)}). It is at its new place; start the move again to go on from there.`,
				);
			}
		}
		// A folder the owner moved in the panel has no old place to go back to: the stack is rolled back only when the old folder is
		// really there with the files in it. Otherwise Docker would make an empty folder at the old path (and Immich would take its
		// pictures for gone), so the stack stays on the folder where the data is.
		let panelMoved = false;
		if (st.touched)
			for (const { leg, mode } of results) {
				if (mode !== "panel") continue;
				const old = await this.d.moveDeps.info(leg.from, "").catch(() => null);
				if (old === null || old.empty) panelMoved = true;
			}
		if (!st.touched) return notes;
		if (panelMoved) notes.push(stackNote.panelStays);
		else if (!folderBack) notes.push(stackNote.stays);
		else if (!st.auto) notes.push(stackNote.byHand);
		else if (st.undo === null || st.undo.rev === null || !this.d.stacks)
			notes.push(stackNote.noRevision);
		else
			try {
				await this.deployed(
					(await this.d.stacks.rollback(st.undo.name, st.undo.rev)).jobId,
					"",
				);
				notes.push(stackNote.back);
			} catch (error) {
				notes.push(stackNote.failed(text(error)));
			}
		return notes;
	}

	// ---- the NAS panel ----

	/** Fingerprint before, wait for "I moved it", fingerprint at the new place, compare. A mismatch switches nothing. */
	private async panelRoute(
		ctx: JobContext<ICloudMoveStartInput>,
		legs: Leg[],
	): Promise<void> {
		let record = this.pendingFor(legs);
		if (!record) {
			const fresh: Pending["legs"] = [];
			for (const leg of legs) {
				if (!(await this.d.moveDeps.info(leg.from, "")))
					throw new NeoError("INVALID", "The folder to move is not there.");
				fresh.push({
					part: leg.part,
					from: leg.from.path,
					to: leg.to.path,
					before: await fingerprint(leg.from.path, {
						reader: this.d.reader,
						signal: ctx.signal,
						now: this.d.clock,
					}),
				});
			}
			record = { legs: fresh, ack: false, at: this.d.clock() };
			this.put({ ...this.row(), pending: record });
		}
		this.panel = legs.map((l) => ({
			part: l.part,
			from: l.from.path,
			to: l.to.path,
		}));
		if (!record.ack) await this.wait("panel", ctx.signal);
		this.phase = "Checking the new place";
		ctx.progress(null, this.phase);
		for (const [i, leg] of legs.entries()) {
			const wanted = (record.legs[i] as Pending["legs"][number])
				.before as Fingerprint;
			const after = await fingerprint(leg.to.path, {
				reader: this.d.reader,
				signal: ctx.signal,
				now: this.d.clock,
			});
			const found = samePlace(wanted, after);
			if (!found.ok) {
				// the owner can put it right and press "I moved it" again
				this.put({ ...this.row(), pending: { ...record, ack: false } });
				throw new NeoError(
					"INVALID",
					`The folder at the new place is not the same as before: ${found.problems.join("; ")}. Nothing was switched.`,
				);
			}
		}
	}

	// ---- Immich's stack ----

	private async changeStack(
		ctx: JobContext<ICloudMoveStartInput>,
		settings: ICloudAccountConfig,
		photos: Leg | undefined,
		image: string,
		st: StackState,
	): Promise<void> {
		const found = await this.immichStack(settings, photos);
		if (!found) return;
		const change = found.change;
		if (change && change.mode !== "none") {
			if (
				change.mode === "auto" &&
				found.auto &&
				change.stack &&
				this.d.stacks
			) {
				const name = change.stack;
				const look = await this.d.stacks.look(name);
				st.undo = { name, rev: look?.deployedRev ?? null };
				st.auto = true;
				// the revision is made only now, after the owner agreed to the change shown before
				if (look?.sha256 && found.auto.text !== look.text)
					await this.d.stacks.save(name, found.auto.text, look.sha256);
				// from here a failure leaves the stack changed: the caller rolls it back to the revision recorded above
				st.touched = true;
				// A bind of the home folder is a finding the stack's deploy asks the owner to acknowledge. Starting this move after the
				// preview said so is that word, for this one finding (a bind outside the roots), and only for a Photos folder in the home.
				const ack: RiskCode[] =
					photos?.to.kind === "home" ? ["bind_outside_roots"] : [];
				await this.deployed(
					(await this.d.stacks.deploy(name, ack, found.newHost)).jobId,
					" Nothing was switched.",
				);
			} else {
				if (change.stack) st.undo = { name: change.stack, rev: null };
				this.phase = "Waiting for you to change Immich's stack";
				ctx.progress(null, `${this.phase}: ${change.newLine}`);
				await this.wait("stack", ctx.signal);
				st.touched = true;
			}
		}
		// Immich must see the new folder now; where it sees it decides what its library imports
		const containers = await this.d.docker.containers({ all: true });
		const immich = settings.immich as ICloudImmich;
		const container = containers.find((c) => c.name === immich.container);
		if (!container) return;
		const newImport = importPathOf(container, found.newHost);
		if (newImport === null)
			throw new NeoError(
				"INVALID",
				"Immich cannot see the new folder yet. Nothing was switched.",
			);
		const oldImport =
			change?.oldImportPath ?? importPathOf(found.container, found.oldHost);
		if (oldImport !== null && oldImport !== newImport)
			await this.retarget(
				ctx,
				immich,
				containers,
				found.newHost,
				oldImport,
				newImport,
				image,
			);
	}

	/** Waits for the stack's deploy (or rollback) job; `then` is added to the message of a failure. */
	private async deployed(jobId: string, then: string): Promise<void> {
		const view = await new Promise<JobView>((resolve) => {
			const known = this.d.jobs.get(jobId);
			if (known && isFinal(known.state)) return resolve(known);
			const off = this.d.jobs.watch(jobId, (v) => {
				if (!isFinal(v.state)) return;
				queueMicrotask(() => off());
				resolve(v);
			});
		});
		// a job that stopped for the owner ends well, and started nothing
		const parked = view.result?.result === "needs-approval";
		if (view.state !== "succeeded" || parked)
			throw new NeoError(
				"INVALID",
				`Immich's stack was not deployed: ${parked ? "it waits for your approval on its page" : view.message || "the job failed"}.${then}`,
			);
	}

	/** The library that imported the old path imports the new one (a run of the worker's image, joined to Immich's network). */
	private async retarget(
		ctx: JobContext<ICloudMoveStartInput>,
		immich: ICloudImmich,
		containers: ContainerRecord[],
		newHost: string,
		oldImport: string,
		newImport: string,
		image: string,
	): Promise<void> {
		const key = this.d.account.immichKey();
		if (key === null)
			throw new NeoError(
				"INVALID",
				"The saved Immich API key cannot be read; enter it again on the iCloud page.",
			);
		const endpoint = immichEndpoint(containers, immich, newHost);
		const dir = join(this.d.journalRoot, `immich-${ctx.id}`);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(dir, "input.json"),
			JSON.stringify({
				mode: "immich-path",
				immich: { url: endpoint.url, key, library: immich.library ?? null },
				from: oldImport,
				to: newImport,
			}),
			{ mode: 0o600 },
		);
		const said = { done: false, failed: false };
		try {
			const out = await this.d.docker.runOnce({
				image,
				args: [],
				mounts: [
					{ type: "bind", source: dir, target: "/job", readOnly: false },
				],
				user: this.d.folders.neoUser,
				network: "bridge",
				...(endpoint.joinNetwork ? { joinNetwork: endpoint.joinNetwork } : {}),
				confined: { memoryMiB: 256, pids: 64, cpus: 1 },
				labels: { [ICLOUD_LABEL]: "1", "dev.neo.job": ctx.id },
				name: `neo-move-${ctx.id}-immich`,
				signal: ctx.signal,
				onLine: (line) => {
					try {
						const event = (JSON.parse(line) as { event?: string }).event;
						if (event === "done") said.done = true;
						if (event === "error") said.failed = true;
					} catch {
						// a traceback or noise
					}
				},
			});
			if (out.code !== 0 || said.failed || !said.done)
				throw new NeoError(
					"INVALID",
					"Immich did not accept the new folder for its library. Nothing was switched.",
				);
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	/**
	 * The account is disconnected: what the last move kept (its undo, a wait in the NAS panel, a half-done rename) belonged to
	 * that account and is dropped, so that another Apple ID connected later is not offered an undo of it.
	 */
	forget(): void {
		if (this.d.jobs.activeParams("icloud.move").length > 0 || this.running)
			throw new NeoError("CONFLICT", MOVING);
		this.d.db.delete(setting).where(eq(setting.key, KEY)).run();
	}

	// ---- undo ----

	/** Brings the folders back as they were: the stack, the old folder's name and the settings. The new copy stays where it is. */
	async undo(): Promise<void> {
		const row = this.row();
		const last = row.last;
		if (!last || last.undone || last.how !== "neod")
			throw new NeoError("CONFLICT", "There is nothing neod can undo.");
		if (this.d.jobs.activeParams("icloud.move").length > 0 || this.running)
			throw new NeoError("CONFLICT", MOVING);
		assertICloudFree(
			this.d.jobs,
			last.legs.flatMap((l) => [l.from.path, l.to.path]),
		);
		const stored = ICloudSettings.safeParse(last.settings);
		if (!stored.success)
			throw new NeoError(
				"INTERNAL",
				"What was stored before the move cannot be read.",
			);
		// the account must still be the one that was moved, with the folders the move gave it: after anything else (the folders
		// changed on the iCloud page, a disconnect and another Apple ID) the old folders are no longer what the settings should have
		const changed = (c: ICloudAccountConfig | null): boolean =>
			!c ||
			c.email !== stored.data.email ||
			!last.after ||
			!isDeepStrictEqual(foldersOf(c), last.after);
		if (changed(this.d.account.settings()))
			throw new NeoError(
				"CONFLICT",
				"The folders were changed after the move (or the account is another one), so it cannot be undone. Nothing was undone. Change the folders on the iCloud page instead.",
			);
		const image = await this.imageFor({
			signal: new AbortController().signal,
			log: () => undefined,
		});
		const run = async (ends: FolderEnd[]): Promise<MoveRun> => ({
			docker: this.d.docker,
			image,
			journalRoot: this.d.journalRoot,
			who: await this.who(ends),
			neoUser: this.d.folders.neoUser,
			labels: { [ICLOUD_LABEL]: "1" },
			name: "neo-move-undo",
			signal: new AbortController().signal,
			today: this.d.today,
		});
		const origins = new Map<string, Last["legs"][number]>();
		for (const leg of last.legs)
			if (leg.mode !== "panel") origins.set(leg.from.path, leg);
		// Look first, change nothing until every folder can be put back. What is at the old name must be nothing, or a folder with
		// nothing in it (Docker makes one for a bind whose folder is missing); anything else stops the undo here. A folder that an
		// earlier undo already put back is not touched again, so that an undo that stopped after the folders can be pressed again.
		const todo: Last["legs"] = [];
		for (const leg of origins.values()) {
			if (leg.mode !== "rename" && leg.oldName === null) continue;
			const kept =
				leg.mode === "rename"
					? leg.to
					: {
							...leg.from,
							path: join(dirname(leg.from.path), leg.oldName ?? ""),
						};
			const there = await this.d.moveDeps.info(kept, "");
			const here = await this.d.moveDeps.info(leg.from, "");
			if (there === null) {
				if (here !== null) continue;
				throw new NeoError(
					"CONFLICT",
					"The folder that was kept is not there any more. Nothing was undone.",
				);
			}
			if (
				here !== null &&
				!(here.empty && here.files === 0 && here.special === 0)
			)
				throw new NeoError(
					"CONFLICT",
					"The old folder's name is taken again. Nothing was undone.",
				);
			todo.push(leg);
		}
		// the folders first, so that the stack finds its old folder when it is rolled back
		for (const leg of todo) {
			if (leg.mode === "rename") {
				// one rename back
				const plan: MovePlan = {
					from: leg.to,
					to: leg.from,
					sameFs: true,
					files: 0,
					bytes: 0,
					freeBytes: 0,
					pieces: [{ src: "", dst: "" }],
					transforms: [],
					resume: false,
				};
				await runMove(plan, await run([leg.from]));
			} else if (leg.oldName !== null) {
				const oldPath = join(dirname(leg.from.path), leg.oldName);
				const oldHost = join(
					dirname(leg.from.host ?? leg.from.path),
					leg.oldName,
				);
				await putBack(
					oldPath,
					leg.from.path.slice(dirname(leg.from.path).length + 1),
					{ path: oldPath, host: oldHost },
					await run([leg.from]),
				);
				forgetOld(this.d.db, oldPath, this.d.clock());
			}
		}
		if (this.d.stacks && last.stack && last.stack.rev !== null) {
			try {
				await this.deployed(
					(await this.d.stacks.rollback(last.stack.name, last.stack.rev)).jobId,
					"",
				);
			} catch (error) {
				// said as it is: the folders are back, the stack and the settings are not; pressing Undo again goes on from here
				throw new NeoError(
					"UNAVAILABLE",
					`The old folder is back under its name, but Immich's stack could not be rolled back (${text(error)}). Press Undo again, or roll the stack back on its page.`,
				);
			}
		}
		const earlier = resolveICloudSettings(stored.data);
		// only the folders go back: what was changed meanwhile (Immich, the content, the notice) stays as it is now
		const now = this.d.account.settings();
		// the undo can take long (the stack rollback is a job) and the iCloud page is not locked meanwhile: the folders are checked
		// again right before the save (no await between this read and the save), so a change made meanwhile is never overwritten
		if (changed(now)) {
			// the folders and the stack are back, only the settings are left as the owner changed them: the undo is done, so it is not
			// offered again (a second press would find the changed folders and say that nothing was undone, which is not true)
			this.put({ ...row, last: { ...last, undone: true } });
			throw new NeoError(
				"CONFLICT",
				"The folders were changed on the iCloud page while the undo ran, so the settings were left as they are now. The old folders are back under their names; check the folders on the iCloud page.",
			);
		}
		const back = now && earlier ? { ...now, ...foldersOf(earlier) } : null;
		if (!back || resolveICloudSettings(storedICloudSettings(back)) === null)
			throw new NeoError(
				"INTERNAL",
				"What was stored before the move cannot be read.",
			);
		this.d.account.save(back, "");
		this.d.account.patch({
			lastTest: null,
			initialised: last.initialised,
			...(last.parts ? { parts: last.parts } : {}),
		});
		this.put({ ...row, last: { ...last, undone: true } });
	}
}

const stepNames = (
	p: Pick<ICloudMoveStartInput, "how" | "confirmStack">,
): string[] => [
	"Check the folders",
	p.how === "panel"
		? "Move in the NAS panel and check the new place"
		: "Copy and check",
	...(p.confirmStack ? ["Change Immich's stack"] : []),
	"Switch the folders",
	...(p.how === "panel" ? [] : ["Set the old folder aside"]),
];

/** The account as it is after the move: only the folders change. */
function switched(
	settings: ICloudAccountConfig,
	input: ICloudMoveInput,
): ICloudAccountConfig {
	if (input.part === "split")
		return {
			...settings,
			legacy: null,
			drive: settings.content.drive ? (input.drive ?? null) : null,
			photos: settings.content.photos ? (input.photos ?? null) : null,
		};
	return {
		...settings,
		[input.part]: input[input.part] ?? settings[input.part],
	};
}

function undoOf(last: Last | null): ICloudMoveUndo | null {
	if (!last || last.undone) return null;
	return {
		at: last.at,
		kept: [
			...new Set(
				last.legs.flatMap((l) =>
					l.oldName === null ? [] : [join(dirname(l.from.path), l.oldName)],
				),
			),
		],
		canUndo: last.how === "neod",
	};
}

/** The stacks service as the move uses it: look at a stack's file, save a new revision, deploy it, roll it back. */
export function stackOpsOf(
	stacks: Pick<
		StackService,
		"get" | "composeGet" | "composeSave" | "validate" | "deploy" | "rollback"
	>,
): StackOps {
	return {
		async look(name) {
			const detail = await stacks.get(name);
			if (!detail) return null;
			const kind = detail.sourceSpec.kind;
			const file = kind === "inline" ? await stacks.composeGet(name) : null;
			return {
				name,
				kind,
				deployedRev: detail.deployedRev,
				text: file?.text ?? null,
				sha256: file?.sha256 ?? null,
			};
		},
		async save(name, text, baseSha256) {
			await stacks.composeSave({ name: name as StackName, text, baseSha256 });
		},
		async deploy(name, acknowledge = [], folder) {
			// what the tick is shown to cover: the findings about that folder in the file as it is saved
			let shown: string[] = [];
			if (folder !== undefined && acknowledge.length > 0) {
				const { text } = await stacks.composeGet(name);
				const check = await stacks.validate({ name: name as StackName, text });
				shown = (check.riskKeys ?? []).filter((key) => {
					const { code, value } = splitRiskKey(key);
					return code === "bind_outside_roots" && value === folder;
				});
			}
			const done = await stacks.deploy({
				name: name as StackName,
				opId: randomUUID(),
				acknowledge,
				shown,
			});
			return { jobId: done.jobId };
		},
		async rollback(name, rev) {
			const done = await stacks.rollback({
				name: name as StackName,
				rev,
				opId: randomUUID(),
			});
			return { jobId: done.jobId };
		},
	};
}
