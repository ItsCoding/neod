import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { type FileEntry, NeoError, removeSecrets } from "@neo/shared";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAgentFile } from "../../db/schema.js";
import { FilesFailure, type FilesService } from "../../files/service.js";
import { agentFileName } from "./names.js";

// The shared folder "Agent files": `~/Agent files` of the login user, one flat folder. Every access goes through the file
// service as that user; a link is never followed, and nothing below `.trash` or with a leading dot is reached by name. A name
// is content: no error and no log line carries one.

export const AGENT_FOLDER = "Agent files";
const TRASH = ".trash";
const TRASH_MS = 30 * 86_400_000;
export const AGENT_FILE_MAX_BYTES = 1024 * 1024;
const FILES_MAX = 500;
const FOLDER_MAX_BYTES = 200 * 1024 * 1024;
/** The most characters one read gives. */
const PART = 200 * 1024;

export interface AgentFile {
	name: string;
	size: number;
	at: number;
	/** Who wrote it last through neod; null: it was put there otherwise. */
	by: "assistant" | "computer" | "owner" | null;
	device: string | null;
	project: string | null;
	session: string | null;
	/** Changed since neod wrote it. */
	changedOutside: boolean;
}

export type AgentWriter =
	| { by: "assistant" | "owner" }
	| { by: "computer"; device: string; project?: string; session?: string };

export type AgentRead =
	{ text: string; next?: number } | { binary: true } | { tooLarge: true };

/** The files of a project (perhaps of some computers only), those one computer wrote, or those any computer wrote. */
export type AgentErasure =
	| { project: string; devices?: readonly string[] }
	| { device: string }
	| "computers";

export interface AgentFiles {
	list(): Promise<{ files: AgentFile[]; bytes: number }>;
	read(name: string, offset?: number): Promise<AgentRead>;
	write(
		name: string,
		text: string,
		by: AgentWriter,
		overwrite: boolean,
	): Promise<{ name: string; size: number }>;
	/** Moves it into the folder's trash. */
	delete(name: string): Promise<void>;
	/** Takes these files away for good, also those waiting in the trash: what a deletion of Memory's data takes with it. */
	erase(what: AgentErasure): Promise<void>;
	/** Removes what has lain in the trash for 30 days. */
	sweep(): Promise<void>;
	/** Where the folder is, for what asks whether a backup holds it. */
	path(): Promise<string>;
}

const noSuchFile = () => new NeoError("NOT_FOUND", "There is no such file");
const badName = () =>
	new NeoError(
		"INVALID",
		"That is not a plain file name: no folders, no leading dot, at most 200 characters",
	);
const notAFolder = () =>
	new NeoError(
		"CONFLICT",
		`“${AGENT_FOLDER}” in the home folder is not a plain folder`,
	);

/** The file service's own words may name a path: only what kind of failure it was goes on. */
function plain(error: unknown): never {
	if (error instanceof FilesFailure) {
		if (error.filesCode === "EXISTS")
			throw new NeoError("CONFLICT", "That name is taken already");
		if (error.filesCode === "NOT_FOUND") throw noSuchFile();
		throw new NeoError("UNAVAILABLE", "The file could not be reached");
	}
	throw error;
}

export function createAgentFiles(deps: {
	db: Db;
	files: Pick<
		FilesService,
		| "homePath"
		| "info"
		| "list"
		| "read"
		| "create"
		| "upload"
		| "rename"
		| "remove"
	>;
	clock: () => number;
}): AgentFiles {
	const { db, files, clock } = deps;
	// one change at a time, so that the limits hold
	let tail: Promise<unknown> = Promise.resolve();
	const alone = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};

	// joined, not glued: the home may be the root of the files, and a path with two slashes is refused
	const path = async () => posix.join(await files.homePath(), AGENT_FOLDER);

	async function entry(at: string): Promise<FileEntry | null> {
		try {
			return await files.info(at);
		} catch (error) {
			if (error instanceof FilesFailure && error.filesCode === "NOT_FOUND")
				return null;
			return plain(error);
		}
	}

	/** The folder's path; null while it is not there. Anything else in its place is refused. */
	async function folder(): Promise<string | null> {
		const at = await path();
		const found = await entry(at);
		if (found && found.type !== "dir") throw notAFolder();
		return found ? at : null;
	}

	async function made(at: string): Promise<void> {
		if (await entry(at)) return;
		await files.create(at, "dir").catch((error) => {
			if (!(error instanceof FilesFailure && error.filesCode === "EXISTS"))
				plain(error);
		});
	}

	/** The files of the folder, as they may be reached by name. */
	async function entries(at: string): Promise<FileEntry[]> {
		const found = await files.list(at).catch(plain);
		return found.entries.filter(
			(e) => e.type === "file" && agentFileName(e.name) !== null,
		);
	}

	/** A plain file of the folder, or an error. */
	async function file(name: string): Promise<{ at: string; info: FileEntry }> {
		if (agentFileName(name) === null) throw badName();
		const within = await folder();
		if (!within) throw noSuchFile();
		const at = `${within}/${name}`;
		const info = await entry(at);
		if (info?.type !== "file") throw noSuchFile();
		return { at, info };
	}

	return {
		path,

		async list() {
			const at = await folder();
			if (!at) return { files: [], bytes: 0 };
			const rows = new Map(
				db
					.select()
					.from(memoryAgentFile)
					.all()
					.map((r) => [r.name, r]),
			);
			const list = (await entries(at))
				.map((e): AgentFile => {
					const known = rows.get(e.name);
					return {
						name: e.name,
						size: e.size,
						at: e.mtime,
						by: known?.by ?? null,
						device: known?.deviceId ?? null,
						project: known?.projectId ?? null,
						session: known?.session ?? null,
						changedOutside:
							known !== undefined &&
							(known.size !== e.size || known.at !== e.mtime),
					};
				})
				.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
			return { files: list, bytes: list.reduce((sum, f) => sum + f.size, 0) };
		},

		async read(name, offset = 0) {
			const { at, info } = await file(name);
			if (info.size > AGENT_FILE_MAX_BYTES) return { tooLarge: true };
			const found = await files.read(at, { noFollow: true }).catch(plain);
			if (found.kind === "toolarge") return { tooLarge: true };
			if (found.kind !== "text") return { binary: true };
			let from = Math.max(0, Math.min(offset, found.content.length));
			// never half a character
			if (/[\uDC00-\uDFFF]/.test(found.content.charAt(from))) from--;
			let to = Math.min(found.content.length, from + PART);
			if (/[\uD800-\uDBFF]/.test(found.content.charAt(to - 1))) to--;
			return {
				text: found.content.slice(from, to),
				...(to < found.content.length ? { next: to } : {}),
			};
		},

		write: (name, text, by, overwrite) =>
			alone(async () => {
				if (agentFileName(name) === null || removeSecrets(name).removed > 0)
					throw badName();
				const data = Buffer.from(removeSecrets(text).text, "utf8");
				if (data.length > AGENT_FILE_MAX_BYTES)
					throw new NeoError("INVALID", "A file written here is at most 1 MiB");
				await folder();
				const within = await path();
				await made(within);
				if (!(await folder())) throw notAFolder();
				const at = `${within}/${name}`;
				const have = await entry(at);
				if (have && have.type !== "file")
					throw new NeoError("CONFLICT", "That name is taken already");
				if (have && !overwrite)
					throw new NeoError("CONFLICT", "That name is taken already");
				const others = (await entries(within)).filter((e) => e.name !== name);
				if (!have && others.length >= FILES_MAX)
					throw new NeoError("CONFLICT", "The folder holds 500 files already");
				if (
					others.reduce((sum, e) => sum + e.size, 0) + data.length >
					FOLDER_MAX_BYTES
				)
					throw new NeoError("CONFLICT", "The folder is full (200 MiB)");
				await files
					.upload({
						dir: within,
						name,
						size: data.length,
						overwrite: have !== null,
						stream: Readable.from([data]),
					})
					.catch(plain);
				const written = await entry(at);
				const values = {
					name,
					by: by.by,
					deviceId: by.by === "computer" ? by.device : null,
					projectId: by.by === "computer" ? (by.project ?? null) : null,
					session: by.by === "computer" ? (by.session ?? null) : null,
					at: written?.mtime ?? clock(),
					size: data.length,
					sha256: createHash("sha256").update(data).digest("hex"),
				};
				db.insert(memoryAgentFile)
					.values(values)
					.onConflictDoUpdate({ target: memoryAgentFile.name, set: values })
					.run();
				return { name, size: data.length };
			}),

		delete: (name) =>
			alone(async () => {
				const { at } = await file(name);
				const trash = `${await path()}/${TRASH}`;
				await made(trash);
				if ((await entry(trash))?.type !== "dir") throw notAFolder();
				const moved = `${clock()}-${name}`;
				await files.rename(at, `${trash}/${moved}`).catch(plain);
				const row = db
					.select()
					.from(memoryAgentFile)
					.where(eq(memoryAgentFile.name, name))
					.get();
				db.delete(memoryAgentFile).where(eq(memoryAgentFile.name, name)).run();
				// what a computer wrote is still found in the trash, so that a deletion of its data takes it
				if (row && (row.deviceId !== null || row.projectId !== null))
					db.insert(memoryAgentFile)
						.values({ ...row, name: `${TRASH}/${moved}` })
						.onConflictDoNothing()
						.run();
			}),

		erase: (what) =>
			alone(async () => {
				const where =
					what === "computers"
						? isNotNull(memoryAgentFile.deviceId)
						: "device" in what
							? eq(memoryAgentFile.deviceId, what.device)
							: and(
									eq(memoryAgentFile.projectId, what.project),
									what.devices &&
										inArray(memoryAgentFile.deviceId, [...what.devices]),
								);
				const rows = db.select().from(memoryAgentFile).where(where).all();
				if (rows.length === 0) return;
				const within = await folder();
				for (const { name } of rows) {
					const at = `${within}/${name}`;
					if (within && (await entry(at))?.type === "file")
						await files.remove(at, false).catch(plain);
					db.delete(memoryAgentFile)
						.where(eq(memoryAgentFile.name, name))
						.run();
				}
			}),

		sweep: () =>
			alone(async () => {
				const within = await folder();
				if (!within) return;
				const trash = `${within}/${TRASH}`;
				if ((await entry(trash))?.type !== "dir") return;
				const found = await files.list(trash).catch(plain);
				for (const old of found.entries) {
					const since = /^(\d+)-/.exec(old.name)?.[1];
					if (since === undefined || clock() - Number(since) < TRASH_MS)
						continue;
					await files
						.remove(`${trash}/${old.name}`, old.type === "dir")
						.catch(plain);
					db.delete(memoryAgentFile)
						.where(eq(memoryAgentFile.name, `${TRASH}/${old.name}`))
						.run();
				}
			}),
	};
}
