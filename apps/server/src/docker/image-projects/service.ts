import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ContainerRecord, DockerDriver, ImageRecord } from "@neo/host";
import {
	DockerfilePath,
	type FilesStatus,
	IMAGE_PROJECTS,
	type ImageBuild,
	type ImageProject,
	ImageProjectName,
	isLocalImageRef,
	localImageRef,
	NeoError,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import { ImageBuildParams } from "../../jobs/kinds/image-build.js";
import type { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import {
	COMPOSE_FILE_MODE,
	PROJECT_DIR_MODE,
	writeFileAtomic,
} from "../../stacks/compose-file.js";
import type { StackFiles } from "../../stacks/files-snapshot.js";
import type { StackStore } from "../../stacks/store.js";
import type { ImageUpdates } from "../update-check.js";
import {
	assertDockerfileFile,
	assertProjectFolders,
	parseBaseImage,
} from "./dockerfile.js";
import { applyRetention } from "./retention.js";
import { type BuildRow, ImageProjectStore, type ProjectRow } from "./store.js";

export interface ImageProjectDeps {
	db: Db;
	docker: DockerDriver;
	jobs: JobService;
	/** `projects`: `NEO_STACKS_ROOT`; `state`: `NEO_STACKS_STATE`. The projects live in `<projects>/.images/<name>`. */
	roots: { projects: string; state: string };
	clock(): number;
	updates: Pick<ImageUpdates, "status" | "check">;
	stacks: StackStore;
	/** The snapshots of the projects' files: `<state>/.images/<project id>/files.git`. */
	files: StackFiles;
	onError?(error: unknown): void;
}

/** What the first Dockerfile of a project says. */
export const STARTER_DOCKERFILE =
	"# Build context: the files of this folder. Edit this file in the Files tab.\nFROM debian:13-slim\n";

const MAX_DOCKERFILE_BYTES = 256 * 1024;

/** `local/<name>` and `local/<name>:latest` are the same reference to Docker. */
const isLatestRef = (ref: string, name: string): boolean =>
	ref === `local/${name}` || ref === localImageRef(name, "latest");

const usesProject = (ref: string, name: string): boolean =>
	ref === `local/${name}` || ref.startsWith(`local/${name}:`);

const newId = (): string => randomBytes(6).toString("hex");

/** What one call of the service reads from Docker, once. */
interface DockerView {
	images: ImageRecord[];
	containers: ContainerRecord[];
}

export class ImageProjectService {
	readonly store: ImageProjectStore;

	constructor(protected readonly o: ImageProjectDeps) {
		this.store = new ImageProjectStore(o.db);
	}

	// ---- folders ----

	/** `<projects>/.images`. */
	get imagesRoot(): string {
		return join(this.o.roots.projects, IMAGE_PROJECTS.FOLDER);
	}

	/**
	 * The folder of a project's files: its own `folder` (an app made below another app folder), else `<projects>/.images/<name>`.
	 * Every use of a project's folder goes through here.
	 */
	folderOf(project: Pick<ProjectRow, "name" | "folder">): string {
		return project.folder ?? join(this.imagesRoot, project.name);
	}

	/** The folder that holds the project's folder: what `assertProjectFolders` looks at first. */
	private parentOf(project: Pick<ProjectRow, "name" | "folder">): string {
		return project.folder ? dirname(project.folder) : this.imagesRoot;
	}

	/** The repository of a project's snapshots (`<state>/.images/<id>`). */
	repoHomeOf(id: string): string {
		return join(this.o.roots.state, IMAGE_PROJECTS.FOLDER, id);
	}

	private async makeFolder(path: string): Promise<void> {
		// the setgid bit is not part of the mode of `mkdir` on every host, and the umask masks the rest: say it again
		await mkdir(path, { recursive: true, mode: PROJECT_DIR_MODE & 0o777 });
		try {
			chmodSync(path, PROJECT_DIR_MODE);
		} catch {
			// a folder neo does not own
		}
	}

	// ---- the Dockerfile ----

	/** The text of the project's Dockerfile for the base-image hint; null when it cannot be read as a plain file. */
	private async dockerfileText(project: ProjectRow): Promise<string | null> {
		try {
			await assertDockerfileFile(this.folderOf(project), project.dockerfile);
			const path = join(this.folderOf(project), project.dockerfile);
			const text = await readFile(path, "utf8");
			return text.length <= MAX_DOCKERFILE_BYTES ? text : null;
		} catch {
			return null;
		}
	}

	// ---- views ----

	private async dockerView(): Promise<DockerView | null> {
		try {
			const [images, containers] = await Promise.all([
				this.o.docker.images(),
				this.o.docker.containers({ all: true }),
			]);
			return { images, containers };
		} catch (error) {
			this.o.onError?.(error);
			return null;
		}
	}

	private latestImageId(name: string, view: DockerView | null): string | null {
		const ref = localImageRef(name, "latest");
		return view?.images.find((i) => i.repoTags.includes(ref))?.id ?? null;
	}

	private staleOf(name: string, view: DockerView | null): string[] {
		const latest = this.latestImageId(name, view);
		if (!view || !latest) return [];
		const stale: string[] = [];
		for (const stack of this.o.stacks.list()) {
			if (stack.deployedRev === null) continue;
			const revision = this.o.stacks.revision(stack.id, stack.deployedRev);
			const services = new Set(
				(revision?.images ?? [])
					.filter((i) => isLatestRef(i.image, name))
					.map((i) => i.service),
			);
			if (services.size === 0) continue;
			const older = view.containers.some(
				(c) =>
					c.project === stack.name &&
					c.service !== null &&
					services.has(c.service) &&
					c.imageId !== latest,
			);
			if (older) stale.push(stack.name);
		}
		return stale.sort();
	}

	private async viewOf(
		project: ProjectRow,
		view: DockerView | null,
	): Promise<ImageProject> {
		const latestId = this.latestImageId(project.name, view);
		const latestBuild = latestId
			? this.store
					.builds(project.id)
					.find((b) => b.state === "succeeded" && b.imageId === latestId)
			: undefined;
		const base = parseBaseImage((await this.dockerfileText(project)) ?? "");
		return {
			id: project.id,
			name: project.name as ImageProjectName,
			dockerfile: project.dockerfile,
			buildArgs: project.buildArgs,
			createdAt: project.createdAt,
			updatedAt: project.updatedAt,
			latest:
				latestBuild && latestId
					? { number: latestBuild.number, imageId: latestId }
					: null,
			baseImage: base
				? {
						ref: base,
						updateAvailable: this.o.updates.status(base)?.available ?? false,
					}
				: null,
			staleStacks: this.staleOf(project.name, view),
		};
	}

	private require(name: string): ProjectRow {
		const row = this.store.byName(name);
		if (!row)
			throw new NeoError(
				"NOT_FOUND",
				`The image project ${name} does not exist`,
			);
		return row;
	}

	async list(): Promise<ImageProject[]> {
		const view = await this.dockerView();
		return Promise.all(this.store.list().map((p) => this.viewOf(p, view)));
	}

	/** Whether a project of that name is in the store (no Docker call). */
	exists(name: string): boolean {
		return this.store.byName(name) !== null;
	}

	async get(name: string): Promise<ImageProject | null> {
		const row = this.store.byName(name);
		return row ? this.viewOf(row, await this.dockerView()) : null;
	}

	/**
	 * Applies the build retention to one project with `keep` builds instead of the usual number: the tags of the older ones go
	 * unless a stack runs or names them or `:latest` points to them. The numbers that were removed.
	 */
	async prune(name: string, keep: number): Promise<number[]> {
		return applyRetention(
			{
				docker: this.o.docker,
				store: this.store,
				stacks: this.o.stacks,
				files: this.o.files,
				onError: this.o.onError,
			},
			this.require(name),
			keep,
		);
	}

	/** The builds of a project, newest first, with the one `:latest` points to marked. */
	async builds(name: string): Promise<ImageBuild[]> {
		const project = this.require(name);
		const latestId = this.latestImageId(name, await this.dockerView());
		return this.store
			.builds(project.id)
			.map((b) => this.buildView(b, latestId));
	}

	protected buildView(row: BuildRow, latestId: string | null): ImageBuild {
		return {
			id: row.id,
			number: row.number,
			state: row.state,
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
			imageId: row.imageId,
			sizeBytes: row.sizeBytes,
			jobId: row.jobId,
			error: row.error,
			isLatest:
				row.state === "succeeded" &&
				row.imageId !== null &&
				row.imageId === latestId,
			filesNote: row.filesNote,
		};
	}

	/** The base image of every project, once and sorted: what the registry pass checks besides the images stacks run. */
	async baseRefs(): Promise<string[]> {
		const refs = new Set<string>();
		for (const project of this.store.list()) {
			const ref = parseBaseImage((await this.dockerfileText(project)) ?? "");
			if (ref) refs.add(ref);
		}
		return [...refs].sort();
	}

	/**
	 * The project's folder against the files of its newest succeeded build (`deployedRev` is that build's number). `none`
	 * before the first build, and when that build's files were not versioned (`note` says why). Every file of the folder
	 * counts: an image project leaves nothing out of its snapshot.
	 */
	async filesStatus(name: string): Promise<FilesStatus> {
		const project = this.require(name);
		const newest = this.store
			.builds(project.id)
			.find((b) => b.state === "succeeded");
		if (!newest?.filesCommit) {
			return {
				state: "none",
				deployedRev: newest?.number ?? null,
				changed: 0,
				paths: [],
				note: newest?.filesNote ?? null,
			};
		}
		return this.o.files.status({
			id: project.id,
			dir: this.folderOf(project),
			deployedRev: newest.number,
			deployedCommit: newest.filesCommit,
			excludePaths: [],
			rules: { alwaysExclude: [] },
		});
	}

	/** The stacks that run an older build than `local/<name>:latest`. */
	async staleStacks(name: string): Promise<string[]> {
		this.require(name);
		return this.staleOf(name, await this.dockerView());
	}

	// ---- changes ----

	/**
	 * `app` makes the project an app (apps/server/src/apps): its folder is `app.folder` (below the apps folder; null keeps the
	 * default place) and it gets no starter Dockerfile, the template brings the files.
	 */
	async create(
		name: string,
		app?: { template: string; folder: string | null },
	): Promise<ImageProject> {
		const parsed = ImageProjectName.safeParse(name);
		if (!parsed.success)
			throw new NeoError("INVALID", "This is not a valid image project name");
		if (this.store.byName(parsed.data))
			throw new NeoError(
				"CONFLICT",
				`An image project named ${parsed.data} already exists`,
			);
		const place = { name: parsed.data, folder: app?.folder ?? null };
		const folder = this.folderOf(place);
		const parent = this.parentOf(place);
		await assertProjectFolders(parent, folder, { skipProject: true });
		const present = await lstat(folder).then(
			() => true,
			() => false,
		);
		if (present)
			throw new NeoError(
				"CONFLICT",
				`The folder ${folder} already exists; pick another name`,
			);
		await this.makeFolder(parent);
		await this.makeFolder(folder);
		if (!app)
			writeFileAtomic(join(folder, "Dockerfile"), STARTER_DOCKERFILE, {
				mode: COMPOSE_FILE_MODE,
				dirMode: PROJECT_DIR_MODE & 0o777,
			});
		const now = this.o.clock();
		const row: ProjectRow = {
			id: newId(),
			name: parsed.data,
			dockerfile: "Dockerfile",
			buildArgs: {},
			createdAt: now,
			updatedAt: now,
			folder: app?.folder ?? null,
			appTemplate: app?.template ?? null,
			appState: "local",
			offloadShare: null,
			lastActivityAt: app ? now : null,
		};
		this.store.insert(row);
		return this.viewOf(row, await this.dockerView());
	}

	async update(
		name: string,
		input: { dockerfile: string; buildArgs: Record<string, string> },
	): Promise<ImageProject> {
		const project = this.require(name);
		await assertProjectFolders(this.parentOf(project), this.folderOf(project));
		await assertDockerfileFile(this.folderOf(project), input.dockerfile);
		this.store.update(project.id, {
			dockerfile: input.dockerfile,
			buildArgs: input.buildArgs,
			updatedAt: this.o.clock(),
		});
		return this.viewOf(this.require(name), await this.dockerView());
	}

	/**
	 * Removes a project: its tags, its folder, its snapshot repository and its rows. Refused while a stack's deployed
	 * revision or a running container uses one of its images, and while a build is waiting or running.
	 */
	async delete(name: string): Promise<void> {
		const project = this.require(name);
		// a link as the project folder is removed as a link by `rm`; one as .images would send the removal elsewhere
		await assertProjectFolders(this.parentOf(project), this.folderOf(project), {
			skipProject: true,
		});
		if (
			this.store
				.inStates("queued", "running")
				.some((b) => b.projectId === project.id)
		)
			throw new NeoError(
				"CONFLICT",
				`A build of ${name} is queued or running; wait for it or cancel it first`,
			);
		const users = new Set<string>();
		for (const stack of this.o.stacks.list()) {
			if (stack.deployedRev === null) continue;
			const revision = this.o.stacks.revision(stack.id, stack.deployedRev);
			if (revision?.images.some((i) => usesProject(i.image, name)))
				users.add(`the stack ${stack.name}`);
		}
		const images = await this.o.docker.images();
		const ids = new Set(
			images
				.filter((i) => i.repoTags.some((t) => usesProject(t, name)))
				.map((i) => i.id),
		);
		for (const b of this.store.builds(project.id))
			if (b.imageId) ids.add(b.imageId);
		for (const c of await this.o.docker.containers()) {
			if (ids.has(c.imageId))
				users.add(
					c.project ? `the stack ${c.project}` : `the container ${c.name}`,
				);
		}
		if (users.size > 0)
			throw new NeoError(
				"CONFLICT",
				`${[...users].sort().join(", ")} use${users.size === 1 ? "s" : ""} images of ${name}. Remove them or change their image first`,
			);
		for (const image of images)
			for (const tag of image.repoTags)
				if (tag.startsWith(`local/${name}:`))
					await this.o.docker.removeImageTag(tag);
		// `rm` never follows a link: a link in the folder goes, its target stays
		await rm(this.folderOf(project), { recursive: true, force: true });
		await rm(this.repoHomeOf(project.id), { recursive: true, force: true });
		this.store.delete(project.id);
	}

	// ---- builds ----

	#chain: Promise<void> = Promise.resolve();
	#unwatch: (() => void) | null = null;

	/** A stack was deployed: the stored "newer local build" answer of the local images it runs is worked out again. */
	async stackDeployed(revision: {
		images: { image: string }[];
	}): Promise<void> {
		const refs = new Set(
			revision.images.map((i) => i.image).filter(isLocalImageRef),
		);
		for (const ref of refs) {
			await this.o.updates.check(ref).catch((error) => this.o.onError?.(error));
		}
	}

	/** Starts watching the jobs: a build whose job ended gives the queue its next build. */
	start(): void {
		if (this.#unwatch) return;
		this.#unwatch = this.o.jobs.onSettled((view, params) => {
			if (view.kind === "image.build") void this.#afterJob(view, params);
		});
	}

	stop(): void {
		this.#unwatch?.();
		this.#unwatch = null;
	}

	/** After a start of neo: rows whose job is gone are failed and the queue goes on. */
	async settle(): Promise<void> {
		await this.pump();
	}

	/**
	 * Queues a build of the project. One build runs at a time across all projects; the others wait, oldest first. The
	 * Dockerfile is looked at now, and again when the build starts.
	 */
	async build(name: string): Promise<ImageBuild> {
		const project = this.require(name);
		await assertProjectFolders(this.parentOf(project), this.folderOf(project));
		await assertDockerfileFile(this.folderOf(project), project.dockerfile);
		const row: BuildRow = {
			id: newId(),
			projectId: project.id,
			number: this.store.nextNumber(project.id),
			state: "queued",
			startedAt: null,
			finishedAt: null,
			imageId: null,
			sizeBytes: null,
			filesCommit: null,
			filesNote: null,
			jobId: null,
			error: null,
		};
		this.store.insertBuild(row);
		await this.pump();
		return this.buildView(this.store.buildById(row.id) ?? row, null);
	}

	/** `docker tag local/<name>:b<N> local/<name>:latest`, with no rebuild. Only a build that succeeded and still has its tag. */
	async useAsLatest(name: string, number: number): Promise<ImageProject> {
		const project = this.require(name);
		const row = this.store.build(project.id, number);
		if (!row)
			throw new NeoError("NOT_FOUND", `The build #${number} does not exist`);
		if (row.state !== "succeeded" || !row.imageId)
			throw new NeoError(
				"CONFLICT",
				`The build #${number} did not succeed or was removed, so it cannot be used as latest`,
			);
		const ref = localImageRef(name, `b${number}`);
		const images = await this.o.docker.images();
		if (!images.some((i) => i.id === row.imageId && i.repoTags.includes(ref)))
			throw new NeoError(
				"CONFLICT",
				`Docker no longer has the tag ${ref}; build again`,
			);
		const latest = localImageRef(name, "latest");
		await this.o.docker.tagImage(ref, latest);
		// the stacks on :latest may now run an older or newer image than it points to
		await this.o.updates
			.check(latest)
			.catch((error) => this.o.onError?.(error));
		return this.viewOf(project, await this.dockerView());
	}

	/** Starts the next waiting build when none runs. One pass at a time. */
	pump(): Promise<void> {
		this.#chain = this.#chain
			.then(() => this.#pumpOnce())
			.catch((error) => this.o.onError?.(error));
		return this.#chain;
	}

	#failRow(row: BuildRow, why: string, cancelled = false): void {
		this.store.updateBuild(row.id, {
			state: cancelled ? "cancelled" : "failed",
			finishedAt: this.o.clock(),
			error: cancelled ? null : why.slice(0, 300),
		});
	}

	async #afterJob(
		view: { id: string; state: string; message: string },
		params: unknown,
	): Promise<void> {
		try {
			// a cancel flips the job at once while the build still stops: wait for it
			await this.o.jobs.ended(view.id);
			const p = ImageBuildParams.safeParse(params);
			const row = p.success
				? this.store.build(p.data.projectId, p.data.number)
				: null;
			// the job writes its row; one that died without doing so is settled here
			if (row && (row.state === "queued" || row.state === "running"))
				this.#failRow(
					row,
					view.message || "The build ended without a result",
					view.state === "cancelled",
				);
			// :latest moved: the stacks that run an older build get the "newer local build available" badge now
			if (p.success && view.state === "succeeded")
				await this.o.updates
					.check(localImageRef(p.data.name, "latest"))
					.catch((error) => this.o.onError?.(error));
		} catch (error) {
			this.o.onError?.(error);
		}
		await this.pump();
	}

	async #pumpOnce(): Promise<void> {
		for (;;) {
			for (const row of this.store.inStates("running")) {
				const view = row.jobId ? this.o.jobs.get(row.jobId) : null;
				if (!view || isFinal(view.state))
					this.#failRow(
						row,
						view?.message ||
							"neod restarted while this build ran; it did not finish",
						view?.state === "cancelled",
					);
			}
			if (this.store.inStates("running").length > 0) return;
			const next = this.store.inStates("queued")[0];
			if (!next) return;
			const project = this.store.byId(next.projectId);
			if (!project) {
				this.#failRow(next, "The project was removed");
				continue;
			}
			this.store.updateBuild(next.id, {
				state: "running",
				startedAt: this.o.clock(),
			});
			try {
				const job = await this.o.jobs.start("image.build", {
					projectId: project.id,
					name: project.name,
					number: next.number,
					dockerfile: project.dockerfile,
					buildArgs: project.buildArgs,
				});
				this.store.updateBuild(next.id, { jobId: job.id });
				return;
			} catch (error) {
				this.#failRow(
					next,
					error instanceof Error ? error.message : "The build did not start",
				);
			}
		}
	}
}
