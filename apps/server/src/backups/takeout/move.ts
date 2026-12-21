import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DockerDriver } from "@neo/host";
import {
	type JobKind,
	NeoError,
	TakeoutLocation,
	TakeoutMoveInput,
	type TakeoutMovePreview,
	type TakeoutMoveState,
	type TakeoutSettings,
	takeoutFoldersProblem,
	takeoutPlace,
	takeoutRunsAsLogin,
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
import {
	clearJournal,
	crossDevice,
	type FolderEnd,
	forgetOld,
	type MoveDeps,
	MoveFailed,
	type MovePlan,
	type MoveRun,
	planMove,
	putBack,
	recordOld,
	runMove,
	setAside,
} from "../../storage/move-folder.js";
import type { ICloudAccount } from "../icloud/account.js";
import { ensureICloudImage } from "../icloud/image.js";
import { TAKEOUT_LABEL } from "./jobs.js";
import {
	locationPlace,
	overlapRefused,
	overlaps,
	type TakeoutDeps,
} from "./paths.js";
import type { TakeoutStore } from "./store.js";
import { loginWho, type WhoDeps } from "./who.js";

// "Move..." for neod's copy of the Google Photos import (docs/google-photos-import.md). The same generic mover as iCloud's
// (`storage/move-folder.ts`): copy, check every file, only then switch the stored folder, and keep the old folder beside itself as
// `_old-<date>-<name>`. One job `takeout.move`. A stopped move goes on where it was when the same two folders are moved again; one
// undo puts the stored folder (and the old folder's name) back and leaves the new copy where it is.
//
// The copy is neod's, the Takeout is the owner's: only the copy moves, and nothing of the Takeout is touched. The index (`/var/lib/neo/takeout`)
// is the copy's and stays with it: the files keep their names below the folder, so nothing in it changes.

export interface TakeoutMoverDeps {
	db: Db;
	clock: () => number;
	store: Pick<TakeoutStore, "state" | "settings" | "patch">;
	jobs: Pick<
		JobService,
		"start" | "activeParams" | "register" | "watch" | "get" | "list"
	>;
	paths: TakeoutDeps;
	who: WhoDeps;
	docker: Pick<DockerDriver, "images" | "buildImage" | "runOnce">;
	/** The iCloud worker's image holds the mover (`apps/server/icloud/move.py`); the account remembers which image is trusted. */
	account: Pick<ICloudAccount, "trustedImage" | "trustImage">;
	moveDeps: MoveDeps;
	/** Where the journals of moves are kept (`/var/lib/neo/storage-move`). */
	journalRoot: string;
	/** `YYYYMMDD` of today in the host's zone. */
	today: () => string;
	/** Makes the folder (a share's through a job, the home folder's as the login user). */
	prepare: (loc: TakeoutLocation) => Promise<void>;
	/** The restic repository's folder, which the copy may not be in. */
	repositoryDir: () => Promise<string | null>;
	/** Every folder of the iCloud archive (share and `/srv`), and the names of those in the home folder. */
	icloudFolders: () => string[];
	icloudHomeFolders: () => string[];
	/** The storage layout (which share is the Home share). */
	layout: WhoDeps["layout"];
	/** The worker's build folder; the shipped one by default. */
	context?: string;
}

const KEY = "storage.move.takeout";

const End = z.object({
	kind: z.enum(["home", "share", "local"]),
	path: z.string(),
	owner: z.enum(["login", "neo"]),
	host: z.string().optional(),
	share: z.string().nullable().optional(),
});

const Last = z.object({
	at: z.number(),
	/** What was stored before: the copy's location (a row with no `place` is a legacy folder, and is put back as it was). */
	before: z.unknown(),
	/** What was stored after it (absent in a record made before this was kept): an undo only goes back from this. */
	after: z.unknown().optional(),
	from: End,
	to: End,
	mode: z.enum(["copy", "rename"]),
	/** The name the old folder got (`_old-...`); null for a rename, or until it is set aside. */
	oldName: z.string().nullable(),
	undone: z.boolean(),
});
type Last = z.infer<typeof Last>;

const Row = z.object({
	last: Last.nullable(),
	/** An earlier try renamed the folder and did not switch (the one-rename route): the old name is gone. */
	half: z.object({ from: z.string(), to: z.string() }).nullable().default(null),
});
type Row = z.infer<typeof Row>;

/** The jobs that write into the copy (an import, a repair, taking it back) or record on it (the duplicates). */
const WROTE_KINDS = [
	"takeout.import",
	"takeout.apply",
	"takeout.undo",
	"takeout.duplicates",
] as const satisfies readonly JobKind[];

const MOVING = "busy: the Google Photos copy is being moved";

const text = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const STEPS = [
	"Check the folders",
	"Copy and check",
	"Switch the folder",
	"Set the old folder aside",
];

export class TakeoutMover {
	private phase: string | null = null;
	private error: string | null = null;
	private notes: string[] = [];
	/** A move runs, or a failed one is still putting back what it changed: nothing else starts or undoes meanwhile. */
	private running = false;

	constructor(private readonly d: TakeoutMoverDeps) {
		d.jobs.register(
			defineJob({
				kind: "takeout.move",
				params: TakeoutMoveInput,
				// it needs the file service and the stores of this process; a restart marks it interrupted and the move goes on where it
				// was when it is started again
				inProcess: true,
				steps: () => STEPS,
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
		return parsed.success ? parsed.data : { last: null, half: null };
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

	private need(): TakeoutSettings {
		const settings = this.d.store.settings();
		if (!settings)
			throw new NeoError("NOT_FOUND", "The import has no folders yet");
		return settings;
	}

	// ---- the folders of the move ----

	private async endOf(loc: TakeoutLocation): Promise<FolderEnd> {
		const place = takeoutPlace(loc);
		const found = await locationPlace(this.d.paths, loc).catch(
			(error: unknown) => {
				throw new NeoError("INVALID", text(error));
			},
		);
		const owner = takeoutRunsAsLogin(loc, this.d.who.layout())
			? "login"
			: "neo";
		if (place === "home")
			return { kind: "home", path: found.path, host: found.host, owner };
		return {
			kind: place === "share" ? "share" : "local",
			path: found.path,
			host: found.host,
			owner,
			...(place === "share" ? { share: loc.share } : {}),
		};
	}

	/** The new place of the copy, checked as `setFolders` checks the copy's folder (the Takeout, iCloud and the repository stay clear). */
	private async checked(
		settings: TakeoutSettings,
		to: TakeoutLocation,
	): Promise<{ from: FolderEnd; to: FolderEnd }> {
		const problem = takeoutFoldersProblem(
			settings.source,
			to,
			this.d.who.layout(),
		);
		if (problem) throw new NeoError("INVALID", problem);
		const from = await this.endOf(settings.archive);
		const next = await this.endOf(to);
		const source = await locationPlace(this.d.paths, settings.source).catch(
			(error: unknown) => {
				throw new NeoError("INVALID", text(error));
			},
		);
		const icloudHome = this.d.paths.home
			? await Promise.all(
					this.d.icloudHomeFolders().map(async (folder) => {
						const base = (await this.d.paths.home?.targets.home())?.path ?? "";
						const path = join(base, folder);
						return this.d.paths.home?.hostPath?.(path) ?? path;
					}),
				)
			: [];
		if (
			overlapRefused([
				source.host,
				next.host ?? next.path,
				...this.d.icloudFolders(),
				...icloudHome,
			])
		)
			throw new NeoError(
				"INVALID",
				"The new folder cannot be inside the Takeout folder or the iCloud archive, or around them.",
			);
		const repository = await this.d.repositoryDir();
		if (repository && overlaps(next.path, repository))
			throw new NeoError(
				"INVALID",
				"The copy cannot be in the folder of the backup repository",
			);
		return { from, to: next };
	}

	private plan(
		from: FolderEnd,
		to: FolderEnd,
		noRename = false,
	): Promise<MovePlan> {
		return planMove({
			from,
			to,
			deps: this.d.moveDeps,
			...(noRename ? { noRename } : {}),
		});
	}

	// ---- preview ----

	async preview(input: TakeoutMoveInput): Promise<TakeoutMovePreview> {
		const parsed = TakeoutMoveInput.parse(input);
		const settings = this.need();
		const { from, to } = await this.checked(settings, parsed.archive);
		const plan = await this.plan(from, to);
		const notes: string[] = [];
		if (this.busyKinds())
			notes.push(
				"A Google Photos job is running. A move starts only when it has ended.",
			);
		if (plan.resume)
			notes.push(
				"A move of these folders was stopped before. It goes on where it was.",
			);
		if (!plan.sameFs && from.owner !== to.owner)
			notes.push(
				`The files are written as the owner of the new folder (${to.owner === "login" ? "you" : "neod"}). If that user cannot read the old folder, the move stops before it copies a file and the old folder stays as it is.${
					to.owner === "login"
						? ""
						: " A folder in your home folder is usually closed to neod; then move it by hand."
				}`,
			);
		if (!plan.sameFs)
			notes.push(
				"The Immich folder of the copy is made of links to the files in Library. A move copies each as a file, so the new folder needs more room than the old one holds.",
			);
		if (settings.immich)
			notes.push(
				"Immich reads the copy's Immich folder. Its stack is not changed by this move: change the folder it mounts by hand.",
			);
		notes.push(
			"A backup of the copy's folder (Backups) keeps the old path until you change it there.",
		);
		return {
			from: from.path,
			to: to.path,
			files: plan.files,
			bytes: plan.bytes,
			freeBytes: plan.freeBytes,
			sameFs: plan.sameFs,
			resume: plan.resume,
			notes,
		};
	}

	/** A Google Photos job (of any kind) is queued or running. */
	private busyKinds(): boolean {
		return [
			"takeout.survey",
			"takeout.import",
			"takeout.audit",
			"takeout.plan",
			"takeout.apply",
			"takeout.undo",
			"takeout.close",
			"takeout.duplicates",
		].some(
			(kind) => this.d.jobs.activeParams(kind as "takeout.import").length > 0,
		);
	}

	// ---- starting ----

	async start(input: TakeoutMoveInput): Promise<{ jobId: string }> {
		const parsed = TakeoutMoveInput.parse(input);
		const settings = this.need();
		if (this.d.jobs.activeParams("takeout.move").length > 0 || this.running)
			throw new NeoError("CONFLICT", MOVING);
		if (this.busyKinds())
			throw new NeoError(
				"CONFLICT",
				"Stop the running Google Photos job first (or wait until it has ended)",
			);
		const { from, to } = await this.checked(settings, parsed.archive);
		// a folder that an earlier try renamed (the one-rename route) is at its new place: there is no old folder to look at
		if (!(await this.renamedAlready(from, to))) await this.plan(from, to);
		this.error = null;
		const job = await this.d.jobs.start("takeout.move", parsed);
		return { jobId: job.id };
	}

	private async renamedAlready(
		from: FolderEnd,
		to: FolderEnd,
	): Promise<boolean> {
		const half = this.row().half;
		if (!half || half.from !== from.path || half.to !== to.path) return false;
		return (
			(await this.d.moveDeps.info(from, "")) === null &&
			(await this.d.moveDeps.info(to, "")) !== null
		);
	}

	state(): TakeoutMoveState {
		const active = this.d.jobs.activeParams("takeout.move")[0];
		const last = this.row().last;
		return {
			jobId: active?.id ?? null,
			phase: active ? this.phase : null,
			error: this.error,
			undo:
				last && !last.undone
					? {
							at: last.at,
							kept:
								last.oldName === null
									? null
									: join(dirname(last.from.path), last.oldName),
						}
					: null,
		};
	}

	// ---- who and where ----

	/** Who the container is: the login user (and the group `neo-stacks`, which shares the journal folder) when the folder is theirs. */
	private async whoOf(end: FolderEnd): Promise<MoveRun["who"]> {
		if (end.owner !== "login") return null;
		try {
			return await loginWho(this.d.who);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			throw new NeoError(
				"UNAVAILABLE",
				"The login user or the group neo-stacks is not known on this host. Run the installer again.",
			);
		}
	}

	private async moveRun(
		ctx: { id: string; progress: JobContext<unknown>["progress"] },
		image: string,
		end: FolderEnd,
		signal: AbortSignal,
	): Promise<MoveRun> {
		return {
			docker: this.d.docker,
			image,
			journalRoot: this.d.journalRoot,
			who: await this.whoOf(end),
			neoUser: this.d.who.neoUser,
			labels: { [TAKEOUT_LABEL]: "1", "dev.neo.job": ctx.id },
			name: `neo-takeout-move-${ctx.id}`,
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
				"The worker image is missing; install again or run the installer (stage 72).",
			);
		});
	}

	// ---- the job ----

	private async run(
		ctx: JobContext<TakeoutMoveInput>,
	): Promise<Record<string, unknown>> {
		this.notes = [];
		let current = -1;
		const go = (index: number, phase: string) => {
			if (current >= 0) ctx.step(current, "done");
			current = index;
			this.phase = phase;
			this.error = null;
			ctx.progress(null, phase);
			ctx.step(current, "running");
		};
		this.running = true;
		try {
			go(0, "Check the folders");
			if (this.busyKinds())
				throw new NeoError(
					"CONFLICT",
					"Stop the running Google Photos job first (or wait until it has ended)",
				);
			const settings = this.need();
			const target = ctx.params.archive;
			const { from, to } = await this.checked(settings, target);
			const image = await this.imageFor(ctx);

			go(1, "Copy and check");
			const renamed = await this.renamedAlready(from, to);
			let plan: MovePlan = renamed
				? ({
						from,
						to,
						sameFs: true,
						files: 0,
						bytes: 0,
						freeBytes: 0,
						pieces: [{ src: "", dst: "" }],
						transforms: [],
						resume: false,
					} satisfies MovePlan)
				: await this.plan(from, to);
			if (!renamed) await this.d.prepare(target);
			// the files belong to whoever runs the worker after the move; a rename keeps the owner, so it is only for folders of one owner
			// (`planMove`)
			const writerOf = (p: MovePlan) => (p.sameFs ? p.from : p.to);
			if (plan.sameFs && !renamed)
				this.put({
					...this.row(),
					half: { from: from.path, to: to.path },
				});
			if (!renamed)
				try {
					await runMove(
						plan,
						await this.moveRun(ctx, image, writerOf(plan), ctx.signal),
					);
				} catch (error) {
					const wasRename = plan.sameFs;
					// a rename that did not happen leaves nothing to resume
					if (wasRename && (await this.d.moveDeps.info(from, "")))
						this.put({ ...this.row(), half: null });
					if (!(wasRename && crossDevice(error))) throw error;
					// two mounts of one file system: the rename cannot cross them, so the folder is copied (and checked) instead
					plan = await this.plan(from, to, true);
					await runMove(
						plan,
						await this.moveRun(ctx, image, writerOf(plan), ctx.signal),
					);
				}

			go(2, "Switch the folder");
			const now = this.need();
			const before = now.archive;
			try {
				this.d.store.patch({ settings: { ...now, archive: target } });
			} catch (error) {
				// the folder was renamed and nothing was switched: it goes back under its name
				if (plan.sameFs) await this.renameBack(ctx, image, from, to);
				throw error;
			}
			const last: Last = {
				at: this.d.clock(),
				before,
				after: target,
				from,
				to,
				mode: plan.sameFs ? "rename" : "copy",
				oldName: null,
				undone: false,
			};
			this.put({ last, half: null });

			// The old folder stays, beside itself, under a new name. That it cannot be renamed does not undo the move: the folder is
			// switched and checked; it is said, and the old folder keeps its name.
			let asideProblem: string | null = null;
			if (!plan.sameFs) {
				go(3, "Set the old folder aside");
				try {
					const aside = await setAside(
						from,
						await this.moveRun(ctx, image, from, new AbortController().signal),
					);
					recordOld(this.d.db, {
						path: aside.oldPath,
						at: this.d.clock(),
						by: "takeout-move",
					});
					last.oldName = aside.oldName;
					this.put({ last, half: null });
				} catch (error) {
					asideProblem = `The folder is switched, but the old folder could not be renamed: ${text(error)}`;
				}
				await clearJournal(this.d.journalRoot, from, to);
			}
			ctx.step(current, "done");
			this.phase = null;
			this.error = asideProblem;
			return { moved: 1 };
		} catch (error) {
			if (current >= 0) ctx.step(current, "failed");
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
			this.running = false;
		}
	}

	/** One rename back: the folder at its new place gets its old name. A run of its own that a stop does not reach. */
	private async renameBack(
		ctx: { id: string; progress: JobContext<unknown>["progress"] },
		image: string,
		from: FolderEnd,
		to: FolderEnd,
	): Promise<void> {
		const plan: MovePlan = {
			from: to,
			to: from,
			sameFs: true,
			files: 0,
			bytes: 0,
			freeBytes: 0,
			pieces: [{ src: "", dst: "" }],
			transforms: [],
			resume: false,
		};
		try {
			await runMove(
				plan,
				await this.moveRun(ctx, image, from, new AbortController().signal),
			);
			this.put({ ...this.row(), half: null });
			this.notes.push("The folder was put back under its old name.");
		} catch (error) {
			this.notes.push(
				`The folder could not be put back under its old name (${text(error)}). It is at its new place; start the move again to go on from there.`,
			);
		}
	}

	// ---- undo ----

	/**
	 * Puts the stored folder back and gives the old folder its name. The new copy stays where it is. Refused when photos were imported
	 * since: they are in the new folder and would be left behind.
	 */
	async undo(): Promise<void> {
		const row = this.row();
		const last = row.last;
		if (!last || last.undone)
			throw new NeoError("CONFLICT", "There is nothing neod can undo.");
		if (this.d.jobs.activeParams("takeout.move").length > 0 || this.running)
			throw new NeoError("CONFLICT", MOVING);
		if (this.busyKinds())
			throw new NeoError(
				"CONFLICT",
				"Stop the running Google Photos job first (or wait until it has ended)",
			);
		const imported = this.d.store.state().lastImport?.at ?? 0;
		if (imported > last.at)
			throw new NeoError(
				"CONFLICT",
				"Photos were imported into the new folder after the move. An undo would leave them there. Move the copy again instead.",
			);
		// Any job that wrote into the new folder since (a repair writes its links and sidecars there, a taking back changes them): the
		// old folder has none of it, and the index and the repairs' records say they are done.
		const wrote = WROTE_KINDS.find((kind) =>
			this.d.jobs.list({ kind }).some((j) => j.createdAt > last.at),
		);
		if (wrote)
			throw new NeoError(
				"CONFLICT",
				"A Google Photos job (an import, a repair or taking one back, or the duplicates) worked in the new folder after the move. An undo would leave that work there and point back to a folder that has none of it. Move the copy again instead.",
			);
		const nowStored = this.d.store.settings()?.archive;
		if (last.after !== undefined && !isDeepStrictEqual(nowStored, last.after))
			throw new NeoError(
				"CONFLICT",
				"The Google Photos folders were changed since the move, so the stored copy is not the moved one any more. Nothing was undone.",
			);
		const before = TakeoutLocation.safeParse(last.before);
		if (!before.success)
			throw new NeoError(
				"INTERNAL",
				"What was stored before the move cannot be read.",
			);
		const settings = this.need();
		const image = await this.imageFor({
			signal: new AbortController().signal,
			log: () => undefined,
		});
		const run = async (end: FolderEnd): Promise<MoveRun> => ({
			...(await this.moveRun(
				{ id: "undo", progress: () => undefined },
				image,
				end,
				new AbortController().signal,
			)),
			name: "neo-takeout-move-undo",
		});
		// look first, change nothing until the folder can be put back
		const kept =
			last.mode === "rename"
				? last.to
				: {
						...last.from,
						path: join(dirname(last.from.path), last.oldName ?? ""),
					};
		if (last.mode === "copy" && last.oldName === null)
			throw new NeoError(
				"CONFLICT",
				"The old folder was not set aside, so there is nothing to put back. Move the copy again instead.",
			);
		const there = await this.d.moveDeps.info(kept, "");
		const here = await this.d.moveDeps.info(last.from, "");
		// a folder that an earlier undo already put back is not touched again, so that an undo that stopped after it can be pressed again
		const putAlready = there === null && here !== null;
		if (there === null && here === null)
			throw new NeoError(
				"CONFLICT",
				"The folder that was kept is not there any more. Nothing was undone.",
			);
		if (
			!putAlready &&
			here !== null &&
			!(here.empty && here.files === 0 && here.special === 0)
		)
			throw new NeoError(
				"CONFLICT",
				"The old folder's name is taken again. Nothing was undone.",
			);
		if (!putAlready && last.mode === "rename") {
			// one rename back
			const plan: MovePlan = {
				from: last.to,
				to: last.from,
				sameFs: true,
				files: 0,
				bytes: 0,
				freeBytes: 0,
				pieces: [{ src: "", dst: "" }],
				transforms: [],
				resume: false,
			};
			await runMove(plan, await run(last.from));
		} else if (!putAlready && last.oldName !== null) {
			const oldPath = join(dirname(last.from.path), last.oldName);
			const oldHost = join(
				dirname(last.from.host ?? last.from.path),
				last.oldName,
			);
			await putBack(
				oldPath,
				last.from.path.slice(dirname(last.from.path).length + 1),
				{ path: oldPath, host: oldHost },
				await run(last.from),
			);
			forgetOld(this.d.db, oldPath, this.d.clock());
		}
		this.d.store.patch({
			settings: { ...settings, archive: before.data },
		});
		this.put({ ...row, last: { ...last, undone: true } });
	}
}
