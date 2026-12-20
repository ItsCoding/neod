import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import {
	ICloudActive,
	ICloudConnectInput,
	ICloudDestination,
	type ICloudFolderList,
	type ICloudImmichTarget,
	ICloudSettings,
	ICloudUpdateInput,
	type ICloudView,
	type JobView,
	type MountName,
	NeoError,
} from "@neo/shared";
import type { z } from "zod";
import type { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { StorageService } from "../../storage/service.js";
import type { ICloudAccount } from "./account.js";
import type { Announcer } from "./announce.js";
import { assertICloudFree } from "./driver.js";
import { immichTargets, isImmich } from "./immich.js";
import { codeFile, ICLOUD_LABEL, stateFile } from "./jobs.js";
import {
	checkArchive,
	destinationPath,
	diskOf,
	ICloudError,
	listFolders,
	overlaps,
	type PathDeps,
	rootOf,
} from "./paths.js";

// What the panel does with the iCloud account. Every change that moves credentials or the archive is confirmed by the
// router; this checks what is chosen before it is stored, so that the first run does not find out.

export interface ICloudServiceDeps {
	account: ICloudAccount;
	jobs: Pick<
		JobService,
		"start" | "activeParams" | "dirOf" | "watch" | "get" | "list"
	>;
	paths: PathDeps;
	storage?: Pick<StorageService, "list" | "ensureMounted"> | undefined;
	docker: Pick<DockerDriver, "containers" | "containerAction">;
	/** The restic repository's folder, which an archive must not be in; null when there is none. */
	repositoryDir: () => Promise<string | null>;
	/** The heads-up before a scheduled run: says whether it could reach the owner now. */
	announce?: Pick<Announcer, "reach"> | undefined;
}

const invalid = (error: unknown): never => {
	if (error instanceof ICloudError)
		throw new NeoError("INVALID", error.message);
	throw error;
};

export class ICloudService {
	constructor(private readonly d: ICloudServiceDeps) {}

	// ---- reading ----

	async view(): Promise<ICloudView> {
		const { account } = this.d;
		const settings = account.settings();
		const state = account.state();
		return {
			available: account.secretsAvailable,
			reason: account.secretsAvailable
				? null
				: "neod's vault key is not loaded, so passwords cannot be stored.",
			account: settings
				? {
						...settings,
						path: destinationPath(this.d.paths.roots, settings.destination),
						disk:
							settings.destination.share === null
								? await diskOf(
										this.d.paths,
										destinationPath(this.d.paths.roots, settings.destination),
									).catch(() => null)
								: null,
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

	private need(): ICloudSettings {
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
		await checkArchive({ ...this.d.paths, sandboxed: true }, destination, {
			email,
			initialised,
		}).catch(invalid);
	}

	/**
	 * The Immich server that is chosen is an Immich container of this host now, and its compose project and service are noted:
	 * the API key is only ever sent to a container that still has them.
	 */
	private async pinImmich<T extends { container: string }>(chosen: T) {
		const found = (await this.d.docker.containers({ all: true })).find(
			(c) => c.name === chosen.container,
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
		const { password, immich, notifyBefore, ...rest } =
			ICloudConnectInput.parse(input);
		if (this.d.account.settings())
			throw new NeoError("CONFLICT", "iCloud is connected already");
		if (!this.d.account.secretsAvailable)
			throw new NeoError("UNAVAILABLE", "neod's vault key is not loaded");
		await this.checkDestination(rest.destination, rest.email, false);
		const { key, ...server } = immich ?? { key: "" };
		const settings = ICloudSettings.parse({
			...rest,
			immich: immich
				? await this.pinImmich({ ...server, container: immich.container })
				: null,
		});
		// before Immich mounts it: Docker would make a missing folder as root, and neo could not write there
		if (settings.immich) await this.folderJob(settings.destination, true);
		this.d.account.create(settings, password, key, notifyBefore ?? true);
	}

	async update(input: z.input<typeof ICloudUpdateInput>): Promise<void> {
		const next = ICloudUpdateInput.parse(input);
		const old = this.need();
		this.idle();
		const moved =
			destinationPath(this.d.paths.roots, next.destination) !==
			destinationPath(this.d.paths.roots, old.destination);
		if (moved) await this.checkDestination(next.destination, old.email, false);
		const { key, ...server } = next.immich ?? { key: "" };
		if (
			next.immich &&
			!key &&
			(old.immich?.container !== next.immich.container ||
				this.d.account.immichKey() === null)
		)
			throw new NeoError("INVALID", "Enter the API key of this Immich server");
		const settings = ICloudSettings.parse({
			email: old.email,
			destination: next.destination,
			content: next.content,
			immich: next.immich
				? await this.pinImmich({ ...server, container: next.immich.container })
				: null,
		});
		if (settings.immich && (moved || !old.immich)) {
			await this.shareUp(settings.destination.share);
			await this.folderJob(settings.destination, true);
		}
		this.d.account.save(settings, key);
		if (next.notifyBefore !== undefined)
			this.d.account.setNotifyBefore(next.notifyBefore);
		if (moved)
			this.d.account.patch({
				initialised: false,
				lastRun: null,
				lastTest: null,
			});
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
		this.d.account.remove();
	}

	async test(): Promise<{ jobId: string }> {
		const settings = this.need();
		await this.shareUp(settings.destination.share);
		const path = destinationPath(this.d.paths.roots, settings.destination);
		assertICloudFree(this.d.jobs, path);
		const job = await this.d.jobs.start("icloud.test", {
			path,
			root: rootOf(this.d.paths.roots, settings.destination),
			immich: settings.immich !== null,
		});
		return { jobId: job.id };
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
		// `wx`: never through a link in the folder the worker can write
		await writeFile(`${file}.tmp`, code, { mode: 0o600, flag: "wx" });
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

	async immichTargets(
		destination: ICloudDestination,
	): Promise<ICloudImmichTarget[]> {
		const photos = join(
			destinationPath(this.d.paths.roots, destination),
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
