import { readFileSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	type ICloudAccountConfig,
	ICloudActive,
	ICloudConnectInput,
	ICloudDestination,
	type ICloudFolderList,
	ICloudImmich,
	type ICloudImmichTarget,
	type ICloudPart,
	type ICloudSuggestions,
	type ICloudTarget,
	ICloudUpdateInput,
	type ICloudView,
	type JobView,
	type MountName,
	NeoError,
	suggestTargets,
} from "@neo/shared";
import type { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { StorageService } from "../../storage/service.js";
import type { ICloudAccount } from "./account.js";
import type { Announcer } from "./announce.js";
import { assertICloudFree } from "./driver.js";
import { chosenImmich, immichTargets, isImmich } from "./immich.js";
import { codeFile, ICLOUD_LABEL, stateFile } from "./jobs.js";
import type { ICloudMover } from "./move.js";
import {
	checkArchive,
	checkTarget,
	destinationPath,
	diskOf,
	diskOfTarget,
	ICloudError,
	listFolders,
	overlaps,
	type PathDeps,
	rootOf,
	targetPlace,
} from "./paths.js";
import { planRun, type RunFolderDeps } from "./run-folders.js";

// What the panel does with the iCloud account. Every change that moves credentials or the archive is confirmed by the
// router; this checks what is chosen before it is stored, so that the first run does not find out.

export interface ICloudServiceDeps {
	account: ICloudAccount;
	jobs: Pick<
		JobService,
		"start" | "activeParams" | "dirOf" | "watch" | "get" | "list"
	>;
	paths: PathDeps;
	/** What a run is told about the folders (the same as the driver's). */
	folders: RunFolderDeps;
	storage?: Pick<StorageService, "list" | "ensureMounted"> | undefined;
	docker: Pick<DockerDriver, "containers" | "containerAction">;
	/** The restic repository's folder, which an archive must not be in; null when there is none. */
	repositoryDir: () => Promise<string | null>;
	/** The folders of the Google Photos import (its Takeout and its copy): an archive must not be in or around them. */
	takeoutFolders?: () => string[] | Promise<string[]>;
	/** The heads-up before a scheduled run: says whether it could reach the owner now. */
	announce?: Pick<Announcer, "reach"> | undefined;
}

const invalid = (error: unknown): never => {
	if (error instanceof ICloudError)
		throw new NeoError("INVALID", error.message);
	throw error;
};

export class ICloudService {
	/** "Move..." of the folders; set by the wiring (it needs the service's checks). */
	move: ICloudMover | undefined;

	constructor(private readonly d: ICloudServiceDeps) {}

	// ---- reading ----

	async view(): Promise<ICloudView> {
		const { account } = this.d;
		const settings = account.settings();
		const state = account.state();
		const folders = settings ? await this.folderViews(settings) : null;
		return {
			available: account.secretsAvailable,
			reason: account.secretsAvailable
				? null
				: "neod's vault key is not loaded, so passwords cannot be stored.",
			account:
				settings && folders
					? {
							email: settings.email,
							content: settings.content,
							immich: settings.immich,
							legacy: settings.legacy,
							drive: folders.drive,
							photos: folders.photos,
							destination: settings.legacy ?? { share: null, folder: "" },
							path: folders.path,
							disk: folders.disk,
							secretsReadable: account.password() !== null,
							signIn: state.signIn
								? (state.signIn as NonNullable<ICloudView["account"]>["signIn"])
								: null,
							lastTest: state.lastTest,
							lastRun: state.lastRun
								? { ...state.lastRun, ...account.saved(state.lastRun.at) }
								: null,
							notifyBefore: account.notifyBefore(),
							headsUp: this.d.announce?.reach() ?? "no-device",
						}
					: null,
			active: this.active(),
		};
	}

	/** The folders as the page shows them: where each is, and the disk of a folder on this host. */
	private async folderViews(settings: ICloudAccountConfig) {
		const { paths } = this.d;
		const one = async (target: ICloudTarget | null) =>
			target
				? {
						target,
						path:
							(await targetPlace(paths, target).catch(() => null))?.path ?? "",
						disk: await diskOfTarget(paths, target),
					}
				: null;
		if (settings.legacy) {
			const path = destinationPath(paths.roots, settings.legacy);
			return {
				drive: null,
				photos: null,
				path,
				disk:
					settings.legacy.share === null
						? await diskOf(paths, path).catch(() => null)
						: null,
			};
		}
		const drive = await one(settings.drive);
		const photos = await one(settings.photos);
		const first = photos ?? drive;
		return {
			drive,
			photos,
			path: first?.path ?? "",
			disk: first?.disk ?? null,
		};
	}

	/** The folders offered to a new connection (the storage layout decides where Photos go). */
	suggestions(): ICloudSuggestions {
		return suggestTargets(this.d.folders.layout());
	}

	/** The iCloud job that runs now, with what it last said about itself. */
	private active(): ICloudView["active"] {
		for (const kind of ["sync", "test"] as const) {
			const row = this.d.jobs.activeParams(`icloud.${kind}`)[0];
			if (!row) continue;
			let said: unknown = {};
			try {
				said = JSON.parse(
					readFileSync(stateFile(this.d.jobs.dirOf(row.id)), "utf8"),
				);
			} catch {
				// not written yet
			}
			// `state.json` is the job's own (see `run-state.ts`); one that is not in this shape shows as a job that has said nothing yet
			const shown = ICloudActive.pick({
				code: true,
				progress: true,
				steps: true,
				phase: true,
				percent: true,
				lines: true,
				retryAt: true,
			})
				.partial()
				.safeParse(said);
			return {
				jobId: row.id,
				kind,
				code: shown.data?.code ?? null,
				progress: shown.data?.progress ?? null,
				steps: shown.data?.steps ?? [],
				phase: shown.data?.phase ?? null,
				percent: shown.data?.percent ?? null,
				lines: shown.data?.lines ?? [],
				retryAt: shown.data?.retryAt ?? null,
			};
		}
		return null;
	}

	// ---- checks ----

	private need(): ICloudAccountConfig {
		const settings = this.d.account.settings();
		if (!settings) throw new NeoError("NOT_FOUND", "iCloud is not connected");
		return settings;
	}

	private idle(): void {
		if (this.active())
			throw new NeoError(
				"CONFLICT",
				"Stop the running iCloud job first (or wait until it has ended)",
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

	private async checkDestination(
		destination: ICloudDestination,
		email: string,
		initialised: boolean,
	): Promise<void> {
		await this.shareUp(destination.share);
		const path = destinationPath(this.d.paths.roots, destination);
		const repository = await this.d.repositoryDir();
		if (repository && overlaps(path, repository))
			throw new NeoError(
				"INVALID",
				"The archive cannot be in the folder of the backup repository",
			);
		await this.notBesideTakeout(path);
		await checkArchive({ ...this.d.paths, sandboxed: true }, destination, {
			email,
			initialised,
		}).catch(invalid);
	}

	/**
	 * The archive and the Google Photos import must not share a tree: Immich would read the copy of the import, and the import's
	 * jobs and the worker would write in each other's folders. A folder in the home folder is compared by the path the file helper gives it, as the import's own folders in the home folder are.
	 * The import refuses the same from its side (`takeout/service.ts`).
	 */
	private async notBesideTakeout(path: string): Promise<void> {
		if (
			(await this.d.takeoutFolders?.())?.some((other) => overlaps(path, other))
		)
			throw new NeoError(
				"INVALID",
				"The archive cannot be in, or around, a folder of the Google Photos import (its Takeout folder or its copy).",
			);
	}

	/** The folder of one part, looked at (and, in the home folder, made) before it is stored. */
	private async checkTargetOf(
		target: ICloudTarget,
		part: ICloudPart,
		email: string,
	): Promise<void> {
		if (target.place === "share") {
			await this.shareUp(target.share);
			const place = await targetPlace(this.d.paths, target);
			const repository = await this.d.repositoryDir();
			if (repository && overlaps(place.path, repository))
				throw new NeoError(
					"INVALID",
					"The archive cannot be in the folder of the backup repository",
				);
			await this.notBesideTakeout(place.path);
		}
		await checkTarget(
			{ ...this.d.paths, sandboxed: true },
			target,
			{ email, initialised: false },
			part,
			target.place === "home",
		).catch(invalid);
	}

	/**
	 * The new folder of a move is there, and fit to be written: a share is mounted, the folder is not in the backup repository's folder
	 * or around the Google Photos import, what is missing of it is made (on a share by a job as neo, in the home folder as the login
	 * user). Whether it is empty is the move's to say: a stopped move leaves files in it, and goes on.
	 */
	async prepareTarget(target: ICloudTarget): Promise<void> {
		if (target.place === "share") {
			await this.shareUp(target.share);
			const place = await targetPlace(this.d.paths, target);
			const repository = await this.d.repositoryDir();
			if (repository && overlaps(place.path, repository))
				throw new NeoError(
					"INVALID",
					"The archive cannot be in the folder of the backup repository",
				);
			await this.notBesideTakeout(place.path);
			await this.folderJob(
				{ share: target.share, folder: target.folder },
				false,
			);
			return;
		}
		const home = this.d.paths.home;
		if (!home)
			throw new NeoError(
				"UNAVAILABLE",
				"The home folder is not available on this host",
			);
		await home.targets.prepare(target.folder).catch(invalid);
	}

	/**
	 * The Immich server that is chosen is an Immich container of this host now, and its compose project and service are noted:
	 * the API key is only ever sent to a container that still has them. `before`: what was chosen until now, for one that is kept.
	 */
	private async pinImmich<T extends { container: string }>(
		chosen: T,
		before: ICloudImmich | null = null,
	) {
		const kept = before?.container === chosen.container ? before : null;
		const found = chosenImmich(
			await this.d.docker.containers({ all: true }),
			kept ?? { container: chosen.container, project: null, service: null },
		);
		if (!found || !isImmich(found))
			throw new NeoError(
				"INVALID",
				`${chosen.container} is not an Immich server on this host`,
			);
		return {
			...chosen,
			project: found.project ?? null,
			service: found.service ?? null,
		};
	}

	/** A folder job, waited for: `/srv` is root's and the server's sandbox writes neither there nor on a share. */
	private async folderJob(
		destination: { share: MountName | null; folder: string },
		photos: boolean,
	): Promise<void> {
		const job = await this.d.jobs.start("icloud.folder", {
			...destination,
			root: rootOf(this.d.paths.roots, destination),
			photos,
		});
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

	// ---- changing ----

	async connect(input: ICloudConnectInput): Promise<void> {
		const {
			password,
			immich,
			notifyBefore,
			destination,
			drive,
			photos,
			...rest
		} = ICloudConnectInput.parse(input);
		if (this.d.account.settings())
			throw new NeoError("CONFLICT", "iCloud is connected already");
		if (!this.d.account.secretsAvailable)
			throw new NeoError("UNAVAILABLE", "neod's vault key is not loaded");
		if (destination)
			await this.checkDestination(destination, rest.email, false);
		for (const [part, target] of [
			["drive", drive],
			["photos", photos],
		] as const)
			if (target) await this.checkTargetOf(target, part, rest.email);
		const { key, ...server } = immich ?? { key: "" };
		const settings: ICloudAccountConfig = {
			...rest,
			legacy: destination ?? null,
			drive: drive ?? null,
			photos: photos ?? null,
			immich: immich
				? ICloudImmich.parse(
						await this.pinImmich({ ...server, container: immich.container }),
					)
				: null,
		};
		// before Immich mounts it: Docker would make a missing folder as root, and neo could not write there (a folder for Photos
		// is mounted as it is: it exists, it was checked above)
		if (settings.immich && settings.legacy)
			await this.folderJob(settings.legacy, true);
		this.d.account.create(settings, password, key, notifyBefore ?? true);
	}

	async update(input: z.input<typeof ICloudUpdateInput>): Promise<void> {
		const next = ICloudUpdateInput.parse(input);
		const old = this.need();
		this.idle();
		if (
			old.legacy
				? next.drive || next.photos || !next.destination
				: next.destination
		)
			throw new NeoError(
				"INVALID",
				old.legacy
					? "This account keeps everything in one folder. Moving it into separate folders is done with Move."
					: "This account has a folder for Drive and one for Photos. Change them here, not as one folder.",
			);
		const movedParts: ICloudPart[] = [];
		let moved = false;
		if (old.legacy && next.destination) {
			moved =
				destinationPath(this.d.paths.roots, next.destination) !==
				destinationPath(this.d.paths.roots, old.legacy);
			if (moved)
				await this.checkDestination(next.destination, old.email, false);
		} else {
			for (const part of ["drive", "photos"] as const) {
				const was = old[part];
				const now = next[part] ?? null;
				if (now && JSON.stringify(was) !== JSON.stringify(now)) {
					await this.checkTargetOf(now, part, old.email);
					movedParts.push(part);
				}
			}
			moved = movedParts.length > 0;
		}
		const { key, ...server } = next.immich ?? { key: "" };
		if (
			next.immich &&
			!key &&
			(old.immich?.container !== next.immich.container ||
				this.d.account.immichKey() === null)
		)
			throw new NeoError("INVALID", "Enter the API key of this Immich server");
		const settings: ICloudAccountConfig = {
			email: old.email,
			legacy: old.legacy ? (next.destination ?? old.legacy) : null,
			drive: old.legacy ? null : (next.drive ?? null),
			photos: old.legacy ? null : (next.photos ?? null),
			content: next.content,
			immich: next.immich
				? ICloudImmich.parse(
						await this.pinImmich(
							{ ...server, container: next.immich.container },
							key ? null : old.immich,
						),
					)
				: null,
		};
		if (settings.immich && settings.legacy && (moved || !old.immich)) {
			await this.shareUp(settings.legacy.share);
			await this.folderJob(settings.legacy, true);
		}
		this.d.account.save(settings, key);
		if (next.notifyBefore !== undefined)
			this.d.account.setNotifyBefore(next.notifyBefore);
		if (moved) {
			const parts = { ...this.d.account.state().parts };
			for (const part of movedParts) parts[part] = false;
			this.d.account.patch({
				...(old.legacy ? { initialised: false } : { parts }),
				lastRun: null,
				lastTest: null,
			});
		}
	}

	setPassword(password: string): void {
		this.need();
		this.idle();
		this.d.account.setPassword(password);
	}

	/** Forgets the account. The copied files stay. */
	disconnect(): void {
		this.need();
		this.idle();
		// what the last move kept (its undo) belongs to this account; refused while a move runs
		this.move?.forget();
		this.d.account.remove();
	}

	async test(): Promise<{ jobId: string }> {
		const settings = this.need();
		for (const target of [settings.drive, settings.photos])
			if (target?.place === "share") await this.shareUp(target.share);
		if (settings.legacy) await this.shareUp(settings.legacy.share);
		const plan = await planRun(this.d.folders, settings, this.d.account).catch(
			invalid,
		);
		assertICloudFree(this.d.jobs, plan.paths);
		const job = await this.d.jobs.start("icloud.test", {
			...plan.params,
			immich: settings.immich !== null,
		});
		return { jobId: job.id };
	}

	/** Whether the worker of this run is the login user (the job was started with `groupAdd`), not neo. */
	private runsAsLogin(jobId: string): boolean {
		for (const kind of ["icloud.sync", "icloud.test"] as const) {
			const row = this.d.jobs.activeParams(kind).find((r) => r.id === jobId);
			const groups = (row?.params as { groupAdd?: unknown } | undefined)
				?.groupAdd;
			if (Array.isArray(groups) && groups.length > 0) return true;
		}
		return false;
	}

	/** Hands the code to the waiting job, which hands it to the worker. */
	async verifyCode(jobId: string, code: string): Promise<void> {
		const active = this.active();
		if (active?.jobId !== jobId || !active.code)
			throw new NeoError(
				"CONFLICT",
				"Nothing is waiting for that code any more",
			);
		const file = codeFile(this.d.jobs.dirOf(jobId));
		// A run as neo (the legacy account, and every folder that is not the login user's) keeps the code `0600` as it always was.
		// A worker that is the login user only reads it, as a member of the group `neo-stacks` of the (setgid) work folder, so the
		// group gets read and nothing more: `0640` (never write, never world).
		const mode = this.runsAsLogin(jobId) ? 0o640 : 0o600;
		// `wx`: never through a link in the folder the worker can write
		await writeFile(`${file}.tmp`, code, { mode, flag: "wx" });
		await chmod(`${file}.tmp`, mode);
		await rename(`${file}.tmp`, file);
	}

	// ---- choosing ----

	async folders(
		share: MountName | null,
		folder: string,
	): Promise<ICloudFolderList> {
		await this.shareUp(share);
		return listFolders(this.d.paths, share, folder).catch(invalid);
	}

	async createFolder(destination: ICloudDestination): Promise<void> {
		const parsed = ICloudDestination.parse(destination);
		await this.shareUp(parsed.share);
		await this.folderJob(parsed, false);
	}

	/** Where Immich would see the pictures: the legacy folder's `Photos`, or the folder for Photos itself. */
	async immichTargets(where: {
		destination?: ICloudDestination | undefined;
		photos?: ICloudTarget | undefined;
	}): Promise<ICloudImmichTarget[]> {
		const photos = where.photos
			? (await targetPlace(this.d.paths, where.photos).catch(invalid)).host
			: join(
					destinationPath(
						this.d.paths.roots,
						where.destination as ICloudDestination,
					),
					"Photos",
				);
		return immichTargets(await this.d.docker.containers({ all: true }), photos);
	}

	/**
	 * Removes what jobs that are over left behind: a killed job process leaves its container, and its work folder with the
	 * sign-in of that run.
	 */
	async sweep(): Promise<void> {
		for (const kind of ["icloud.sync", "icloud.test"] as const)
			for (const job of this.d.jobs.list({ kind }))
				if (isFinal(job.state))
					await rm(join(this.d.jobs.dirOf(job.id), "work"), {
						recursive: true,
						force: true,
					});
		for (const c of await this.d.docker.containers({ all: true })) {
			if (c.labels[ICLOUD_LABEL] !== "1") continue;
			const job = this.d.jobs.get(c.labels["dev.neo.job"] ?? "");
			if (job && !isFinal(job.state)) continue;
			if (c.state === "running" || c.state === "restarting")
				await this.d.docker.containerAction(c.id, "stop");
			await this.d.docker.containerAction(c.id, "remove");
		}
	}
}
