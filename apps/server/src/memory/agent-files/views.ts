import {
	type MemoryAgentFolder,
	type MemoryAgentVersions,
	NeoError,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	backupItem,
	memoryDevice,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import type { AgentFile, AgentFiles } from "./store.js";

// The shared folder as the Memory app shows it: who wrote a file under its name, and whether a backup holds the folder.

/** An enabled folder backup of the owner's whose paths hold the folder, and leaves it in. */
function backedUp(db: Db, folder: string): boolean {
	return db
		.select({ config: backupItem.config })
		.from(backupItem)
		.where(
			and(eq(backupItem.kind, "host-folders"), eq(backupItem.enabled, true)),
		)
		.all()
		.some(({ config }) => {
			const { paths, excludes } = (config ?? {}) as {
				paths?: unknown;
				excludes?: unknown;
			};
			return (
				Array.isArray(paths) &&
				paths.some(
					(path) =>
						typeof path === "string" &&
						(folder === path ||
							folder.startsWith(`${path.replace(/\/+$/, "")}/`)),
				) &&
				!(
					Array.isArray(excludes) &&
					excludes.some((e) => String(e).includes("Agent files"))
				)
			);
		});
}

function shown(db: Db, file: AgentFile): MemoryAgentFolder["files"][number] {
	const computer = file.device
		? db
				.select({ name: memoryDevice.name })
				.from(memoryDevice)
				.where(eq(memoryDevice.id, file.device))
				.get()
		: undefined;
	const project = file.project
		? db
				.select({ name: memoryProject.name })
				.from(memoryProject)
				.where(eq(memoryProject.id, file.project))
				.get()
		: undefined;
	const session =
		file.session && file.device
			? db
					.select({ id: memorySession.id, title: memorySession.title })
					.from(memorySession)
					.where(
						and(
							eq(memorySession.deviceId, file.device),
							eq(memorySession.externalId, file.session),
						),
					)
					.get()
			: undefined;
	return {
		name: file.name,
		size: file.size,
		at: file.at,
		by: file.by,
		computer: computer?.name ?? null,
		project: project?.name ?? null,
		projectId: file.project,
		session: session ?? null,
		changedOutside: file.changedOutside,
	};
}

export async function agentVersions(
	db: Db,
	files: AgentFiles,
	name: string,
): Promise<MemoryAgentVersions> {
	return (await files.versions(name)).map(({ id, by, device, at, size }) => ({
		id,
		by,
		computer:
			(device &&
				db
					.select({ name: memoryDevice.name })
					.from(memoryDevice)
					.where(eq(memoryDevice.id, device))
					.get()?.name) ||
			null,
		at,
		size,
	}));
}

export async function agentFolder(
	db: Db,
	files: AgentFiles | undefined,
): Promise<MemoryAgentFolder> {
	const nothing = {
		available: files !== undefined,
		blocked: false,
		path: null,
		files: [],
		bytes: 0,
		backedUp: false,
	};
	if (!files) return nothing;
	try {
		const listed = await files.list();
		const path = await files.path();
		return {
			...nothing,
			files: listed.files.slice(0, 1000).map((file) => shown(db, file)),
			bytes: listed.bytes,
			path,
			backedUp: backedUp(db, path),
		};
	} catch (error) {
		if (error instanceof NeoError && error.code === "CONFLICT")
			return { ...nothing, blocked: true };
		throw error;
	}
}
