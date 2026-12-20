import type { ImageBuildState } from "@neo/shared";
import { and, asc, desc, eq, inArray, max, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { imageBuild, imageProject } from "../../db/schema.js";

export interface ProjectRow {
	id: string;
	name: string;
	dockerfile: string;
	buildArgs: Record<string, string>;
	createdAt: number;
	updatedAt: number;
	/** Where the files are; null is `<NEO_STACKS_ROOT>/.images/<name>` (every project before apps). */
	folder: string | null;
	/** The template id of an app; null: not an app. */
	appTemplate: string | null;
	appState: "local" | "offloading" | "offloaded";
	/** The share the archive of an offloaded app is on; null while it is local. */
	offloadShare: string | null;
	/** Epoch ms of the last app tool, `container_exec` or file call (an app only). */
	lastActivityAt: number | null;
}

export interface BuildRow {
	id: string;
	projectId: string;
	number: number;
	state: ImageBuildState;
	startedAt: number | null;
	finishedAt: number | null;
	imageId: string | null;
	sizeBytes: number | null;
	filesCommit: string | null;
	filesNote: string | null;
	jobId: string | null;
	error: string | null;
}

export type ProjectPatch = Partial<
	Pick<
		ProjectRow,
		| "dockerfile"
		| "buildArgs"
		| "updatedAt"
		| "folder"
		| "appState"
		| "offloadShare"
		| "lastActivityAt"
	>
>;
export type BuildPatch = Partial<Omit<BuildRow, "id" | "projectId" | "number">>;

const toProject = (r: typeof imageProject.$inferSelect): ProjectRow => ({
	id: r.id,
	name: r.name,
	dockerfile: r.dockerfile,
	buildArgs: r.buildArgs,
	createdAt: r.createdAt,
	updatedAt: r.updatedAt,
	folder: r.folder,
	appTemplate: r.appTemplate,
	appState: r.appState,
	offloadShare: r.offloadShare,
	lastActivityAt: r.lastActivityAt,
});

const toBuild = (r: typeof imageBuild.$inferSelect): BuildRow => ({
	...r,
	state: r.state as ImageBuildState,
});

/** The rows of image projects and their builds. A job process opens its own connection and uses this class as well. */
export class ImageProjectStore {
	constructor(private readonly db: Db) {}

	list(): ProjectRow[] {
		return this.db
			.select()
			.from(imageProject)
			.orderBy(asc(imageProject.name))
			.all()
			.map(toProject);
	}

	byName(name: string): ProjectRow | null {
		const row = this.db
			.select()
			.from(imageProject)
			.where(eq(imageProject.name, name))
			.get();
		return row ? toProject(row) : null;
	}

	/** The projects that are apps, by name. */
	apps(): ProjectRow[] {
		return this.list().filter((p) => p.appTemplate !== null);
	}

	byId(id: string): ProjectRow | null {
		const row = this.db
			.select()
			.from(imageProject)
			.where(eq(imageProject.id, id))
			.get();
		return row ? toProject(row) : null;
	}

	insert(row: ProjectRow): void {
		this.db.insert(imageProject).values(row).run();
	}

	update(id: string, patch: ProjectPatch): void {
		this.db
			.update(imageProject)
			.set(patch)
			.where(eq(imageProject.id, id))
			.run();
	}

	/** The project and every build row of it. */
	delete(id: string): void {
		this.db.delete(imageBuild).where(eq(imageBuild.projectId, id)).run();
		this.db.delete(imageProject).where(eq(imageProject.id, id)).run();
	}

	// ---- builds ----

	/** The builds of a project, newest first. */
	builds(projectId: string): BuildRow[] {
		return this.db
			.select()
			.from(imageBuild)
			.where(eq(imageBuild.projectId, projectId))
			.orderBy(desc(imageBuild.number))
			.all()
			.map(toBuild);
	}

	build(projectId: string, number: number): BuildRow | null {
		const row = this.db
			.select()
			.from(imageBuild)
			.where(
				and(eq(imageBuild.projectId, projectId), eq(imageBuild.number, number)),
			)
			.get();
		return row ? toBuild(row) : null;
	}

	buildById(id: string): BuildRow | null {
		const row = this.db
			.select()
			.from(imageBuild)
			.where(eq(imageBuild.id, id))
			.get();
		return row ? toBuild(row) : null;
	}

	/** The number of the next build of a project (numbers are never reused). */
	nextNumber(projectId: string): number {
		const row = this.db
			.select({ top: max(imageBuild.number) })
			.from(imageBuild)
			.where(eq(imageBuild.projectId, projectId))
			.get();
		return (row?.top ?? 0) + 1;
	}

	insertBuild(row: BuildRow): void {
		this.db.insert(imageBuild).values(row).run();
	}

	updateBuild(id: string, patch: BuildPatch): void {
		this.db.update(imageBuild).set(patch).where(eq(imageBuild.id, id)).run();
	}

	/** Builds in the given states in the order they were inserted: the queue order of the builds that wait. */
	inStates(...states: ImageBuildState[]): BuildRow[] {
		return this.db
			.select()
			.from(imageBuild)
			.where(inArray(imageBuild.state, states))
			.orderBy(sql`rowid`)
			.all()
			.map(toBuild);
	}
}
