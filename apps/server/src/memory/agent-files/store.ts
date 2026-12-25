import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Readable } from "node:stream";
import {
	type FileEntry,
	NeoError,
	removeSecrets,
	shownChange,
} from "@neo/shared";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAgentFile, memoryAgentVersion } from "../../db/schema.js";
import { FilesFailure, type FilesService } from "../../files/service.js";
import { agentFileName } from "./names.js";

// The shared folder "Agent files": `~/Agent files` of the login user, one flat folder. Every access goes through the file
// service as that user; a link is never followed, and nothing below `.trash` or with a leading dot is reached by name. A name
// is content: no error and no log line carries one.

export const AGENT_FOLDER = "Agent files";
const TRASH = ".trash";
const VERSIONS = ".versions";
const VERSIONS_KEPT = 10;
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

/** Who changed a file last, and whether the owner has seen it in Memory since. */
export interface AgentAbout {
	/** Null: it was put there or changed outside Memory. */
	by: AgentFile["by"];
	device: string | null;
	at: number;
	unseen: boolean;
	outside: boolean;
}

/** What a file held before it was written over. */
export interface AgentVersion {
	id: string;
	by: AgentFile["by"];
	device: string | null;
	project: string | null;
	session: string | null;
	/** When it was written. */
	at: number;
	size: number;
}

/** What writing a text would change, to ask about. `base` names the file as it was looked at. */
export interface AgentPreview {
	exists: boolean;
	/** The size now; null: there is no such file. */
	was: number | null;
	size: number;
	added: number;
	removed: number;
	/** The whole change as it is shown (`shownChange`): every line that goes or comes. */
	change: string[];
	/** False where what is there now is not text that could be compared. */
	compared: boolean;
	base: string | null;
}

/** The files of a project (perhaps of some computers only), those one computer wrote, or those any computer wrote. */
export type AgentErasure =
	| { project: string; devices?: readonly string[] }
	| { device: string }
	| "computers";

export interface AgentFiles {
	list(): Promise<{ files: AgentFile[]; bytes: number }>;
	read(name: string, offset?: number): Promise<AgentRead>;
	about(name: string): Promise<AgentAbout>;
	/** The owner has read it in Memory. */
	looked(name: string): Promise<void>;
	/** What is at a name now, for a question before it is changed. `text` null: it is no text to compare. */
	now(name: string): Promise<{
		exists: boolean;
		size: number | null;
		text: string | null;
		base: string | null;
	}>;
	preview(name: string, text: string): Promise<AgentPreview>;
	/** `base`, from `preview`: nothing is written if the file is another by now. What was there is kept as a version. */
	write(
		name: string,
		text: string,
		by: AgentWriter,
		overwrite: boolean,
		base?: string | null,
	): Promise<{ name: string; size: number }>;
	/** Newest first, at most ten. */
	versions(name: string): Promise<AgentVersion[]>;
	readVersion(name: string, id: string, offset?: number): Promise<AgentRead>;
	/** Puts an earlier version back, as the owner's. */
	restore(name: string, id: string): Promise<void>;
	/** Moves it into the folder's trash. `base` as for `write`. */
	delete(name: string, base?: string | null): Promise<void>;
	/** Takes these files away for good, also those waiting in the trash: what a deletion of Memory's data takes with it. */
	erase(what: AgentErasure): Promise<void>;
	/** Removes what has lain in the trash for 30 days. */
	sweep(): Promise<void>;
	/** Where the folder is, for what asks whether a backup holds it. */
	path(): Promise<string>;
}

const sha256 = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");

const baseOf = (info: FileEntry | null) =>
	info ? `${info.size}:${info.mtime}` : null;

function part(content: string, offset: number): AgentRead {
	let from = Math.max(0, Math.min(offset, content.length));
	// never half a character
	if (/[\uDC00-\uDFFF]/.test(content.charAt(from))) from--;
	let to = Math.min(content.length, from + PART);
	if (/[\uD800-\uDBFF]/.test(content.charAt(to - 1))) to--;
	return {
		text: content.slice(from, to),
		...(to < content.length ? { next: to } : {}),
	};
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
		| "download"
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

	const rowOf = (name: string) =>
		db
			.select()
			.from(memoryAgentFile)
			.where(eq(memoryAgentFile.name, name))
			.get();

	/** What a file at this path holds, as a text; null where it is no text or too large. */
	async function textAt(at: string, info: FileEntry): Promise<string | null> {
		if (info.size > AGENT_FILE_MAX_BYTES) return null;
		const found = await files.read(at, { noFollow: true }).catch(plain);
		return found.kind === "text" ? found.content : null;
	}

	/** The hash of a file's bytes, whatever it holds and however large it is. */
	async function hashOf(at: string): Promise<string> {
		const download = await files.download(at).catch(plain);
		const hash = createHash("sha256");
		try {
			for await (const chunk of download.body) hash.update(chunk as Buffer);
		} catch (error) {
			download.abort();
			return plain(error);
		} finally {
			download.done();
		}
		return hash.digest("hex");
	}

	/** Whether the file at this path still holds what neod wrote there, by its bytes. */
	const holds = async (
		at: string,
		info: FileEntry,
		row: { size: number; sha256: string },
	) => info.size === row.size && (await hashOf(at)) === row.sha256;

	const versionRows = (name: string) =>
		db
			.select()
			.from(memoryAgentVersion)
			.where(eq(memoryAgentVersion.name, name))
			.orderBy(sql`rowid desc`)
			.all();

	async function dropVersion(within: string, id: string): Promise<void> {
		const at = `${within}/${VERSIONS}/${id}`;
		if ((await entry(at))?.type === "file")
			await files.remove(at, false).catch(plain);
		db.delete(memoryAgentVersion).where(eq(memoryAgentVersion.id, id)).run();
	}

	/** Moves what is at a name aside, to be its newest version. */
	async function keepVersion(
		within: string,
		name: string,
		info: FileEntry,
	): Promise<string> {
		const aside = `${within}/${VERSIONS}`;
		await made(aside);
		if ((await entry(aside))?.type !== "dir") throw notAFolder();
		const id = randomUUID();
		const row = rowOf(name);
		const ours = row && (await holds(`${within}/${name}`, info, row));
		await files.rename(`${within}/${name}`, `${aside}/${id}`).catch(plain);
		db.insert(memoryAgentVersion)
			.values({
				id,
				name,
				by: ours ? row.by : null,
				deviceId: ours ? row.deviceId : null,
				projectId: ours ? row.projectId : null,
				session: ours ? row.session : null,
				at: info.mtime,
				size: info.size,
				sha256: ours ? row.sha256 : "",
				replacedAt: clock(),
			})
			.run();
		return id;
	}

	/** The newest version becomes the file again, where one is left. */
	async function bringBack(within: string, name: string): Promise<void> {
		const [last] = versionRows(name);
		if (!last) return;
		const from = `${within}/${VERSIONS}/${last.id}`;
		if ((await entry(from))?.type !== "file") return;
		const at = `${within}/${name}`;
		await files.rename(from, at).catch(plain);
		db.delete(memoryAgentVersion)
			.where(eq(memoryAgentVersion.id, last.id))
			.run();
		const written = await entry(at);
		if (!last.by || !written) return;
		db.insert(memoryAgentFile)
			.values({
				name,
				by: last.by,
				deviceId: last.deviceId,
				projectId: last.projectId,
				session: last.session,
				at: written.mtime,
				size: written.size,
				sha256: last.sha256,
			})
			.run();
	}

	/** Past ten, a version goes. What no computer and not the Assistant wrote is the owner's: it goes to the trash. */
	async function prune(within: string, name: string): Promise<void> {
		for (const old of versionRows(name).slice(VERSIONS_KEPT)) {
			const owners =
				old.by !== "assistant" &&
				old.deviceId === null &&
				old.projectId === null;
			const at = `${within}/${VERSIONS}/${old.id}`;
			if (owners && (await entry(at))?.type === "file") {
				const trash = `${within}/${TRASH}`;
				await made(trash);
				if ((await entry(trash))?.type !== "dir") throw notAFolder();
				let when = clock();
				while (await entry(`${trash}/${when}-${name}`)) when++;
				await files.rename(at, `${trash}/${when}-${name}`).catch(plain);
			}
			await dropVersion(within, old.id);
		}
	}

	async function now(name: string) {
		if (agentFileName(name) === null || removeSecrets(name).removed > 0)
			throw badName();
		const within = await folder();
		const info = within ? await entry(`${within}/${name}`) : null;
		if (info && info.type !== "file")
			throw new NeoError("CONFLICT", "That name is taken already");
		return {
			exists: info !== null,
			size: info?.size ?? null,
			text: info ? await textAt(`${within}/${name}`, info) : null,
			base: baseOf(info),
		};
	}

	return {
		path,
		now,

		async about(name) {
			const { info } = await file(name);
			const row = rowOf(name);
			const outside =
				row !== undefined && (row.size !== info.size || row.at !== info.mtime);
			const known = outside ? undefined : row;
			return {
				by: known?.by ?? null,
				device: known?.deviceId ?? null,
				at: info.mtime,
				unseen:
					row !== undefined &&
					row.lookedAt !== info.mtime &&
					known?.by !== "owner",
				outside,
			};
		},

		async looked(name) {
			const { info } = await file(name);
			db.update(memoryAgentFile)
				.set({ lookedAt: info.mtime })
				.where(eq(memoryAgentFile.name, name))
				.run();
		},

		async preview(name, text) {
			const next = removeSecrets(text).text;
			const there = await now(name);
			const { lines, added, removed } = shownChange(there.text ?? "", next);
			return {
				exists: there.exists,
				was: there.size,
				size: Buffer.byteLength(next),
				added,
				removed,
				change: lines,
				compared: !there.exists || there.text !== null,
				base: there.base,
			};
		},

		async versions(name) {
			if (agentFileName(name) === null) throw badName();
			return versionRows(name).map((row) => ({
				id: row.id,
				by: row.by,
				device: row.deviceId,
				project: row.projectId,
				session: row.session,
				at: row.at,
				size: row.size,
			}));
		},

		async readVersion(name, id, offset = 0) {
			if (!versionRows(name).some((row) => row.id === id)) throw noSuchFile();
			const within = await folder();
			const at = `${within}/${VERSIONS}/${id}`;
			const info = within ? await entry(at) : null;
			if (info?.type !== "file") throw noSuchFile();
			if (info.size > AGENT_FILE_MAX_BYTES) return { tooLarge: true };
			const content = await textAt(at, info);
			return content === null ? { binary: true } : part(content, offset);
		},

		restore: (name, id) =>
			alone(async () => {
				const version = versionRows(name).find((row) => row.id === id);
				if (!version) throw noSuchFile();
				const { at, info } = await file(name);
				const within = await path();
				const from = `${within}/${VERSIONS}/${id}`;
				if ((await entry(from))?.type !== "file") throw noSuchFile();
				await keepVersion(within, name, info);
				await files.rename(from, at).catch(plain);
				db.delete(memoryAgentVersion)
					.where(eq(memoryAgentVersion.id, id))
					.run();
				const written = await entry(at);
				// the owner's choice, so nobody is told it is unconfirmed; a computer's words stay that computer's data
				const values = {
					name,
					by: "owner" as const,
					deviceId: version.deviceId,
					projectId: version.projectId,
					session: version.session,
					at: written?.mtime ?? clock(),
					size: written?.size ?? version.size,
					sha256: version.sha256,
					lookedAt: written?.mtime ?? clock(),
				};
				db.insert(memoryAgentFile)
					.values(values)
					.onConflictDoUpdate({ target: memoryAgentFile.name, set: values })
					.run();
				await prune(within, name);
			}),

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
			return part(found.content, offset);
		},

		write: (name, text, by, overwrite, base) =>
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
				if (base !== undefined && baseOf(have) !== base)
					throw new NeoError(
						"CONFLICT",
						"The file changed since it was shown. Nothing was written.",
					);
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
				const kept = have ? await keepVersion(within, name, have) : null;
				try {
					await files.upload({
						dir: within,
						name,
						size: data.length,
						overwrite: false,
						stream: Readable.from([data]),
					});
				} catch (error) {
					// put back what was moved aside: nothing was written
					if (kept) {
						await files.rename(`${within}/${VERSIONS}/${kept}`, at);
						db.delete(memoryAgentVersion)
							.where(eq(memoryAgentVersion.id, kept))
							.run();
					}
					plain(error);
				}
				if (kept) await prune(within, name);
				const written = await entry(at);
				const values = {
					name,
					by: by.by,
					deviceId: by.by === "computer" ? by.device : null,
					projectId: by.by === "computer" ? (by.project ?? null) : null,
					session: by.by === "computer" ? (by.session ?? null) : null,
					at: written?.mtime ?? clock(),
					size: data.length,
					sha256: sha256(data),
					// what the owner wrote, they have seen
					lookedAt: by.by === "owner" ? (written?.mtime ?? clock()) : null,
				};
				db.insert(memoryAgentFile)
					.values(values)
					.onConflictDoUpdate({ target: memoryAgentFile.name, set: values })
					.run();
				return { name, size: data.length };
			}),

		delete: (name, base) =>
			alone(async () => {
				const { at, info } = await file(name);
				if (base !== undefined && baseOf(info) !== base)
					throw new NeoError(
						"CONFLICT",
						"The file changed since it was shown. Nothing was deleted.",
					);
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
				const earlier = db
					.select({ id: memoryAgentVersion.id })
					.from(memoryAgentVersion)
					.where(
						what === "computers"
							? isNotNull(memoryAgentVersion.deviceId)
							: "device" in what
								? eq(memoryAgentVersion.deviceId, what.device)
								: and(
										eq(memoryAgentVersion.projectId, what.project),
										what.devices &&
											inArray(memoryAgentVersion.deviceId, [...what.devices]),
									),
					)
					.all();
				if (rows.length === 0 && earlier.length === 0) return;
				const within = await folder();
				// their versions first, so that what comes back below is not one of them
				for (const { id } of earlier)
					if (within) await dropVersion(within, id);
					else
						db.delete(memoryAgentVersion)
							.where(eq(memoryAgentVersion.id, id))
							.run();
				for (const row of rows) {
					const at = `${within}/${row.name}`;
					const info = within ? await entry(at) : null;
					// a file that holds something else by now is the owner's: it stays
					const theirs = info?.type === "file" && (await holds(at, info, row));
					if (theirs) await files.remove(at, false).catch(plain);
					db.delete(memoryAgentFile)
						.where(eq(memoryAgentFile.name, row.name))
						.run();
					if (theirs && within && !row.name.startsWith(`${TRASH}/`))
						await bringBack(within, row.name);
				}
			}),

		sweep: () =>
			alone(async () => {
				const within = await folder();
				if (!within) return;
				const trash = `${within}/${TRASH}`;
				const waiting = new Set<string>();
				if ((await entry(trash))?.type === "dir") {
					const found = await files.list(trash).catch(plain);
					for (const old of found.entries) {
						const [, since, name] = /^(\d+)-(.*)$/s.exec(old.name) ?? [];
						if (since === undefined || clock() - Number(since) < TRASH_MS) {
							if (name !== undefined) waiting.add(name);
							continue;
						}
						await files
							.remove(`${trash}/${old.name}`, old.type === "dir")
							.catch(plain);
						db.delete(memoryAgentFile)
							.where(eq(memoryAgentFile.name, `${TRASH}/${old.name}`))
							.run();
					}
				}
				for (const { name } of await entries(within)) waiting.add(name);
				// versions of a file that is neither there nor in the trash, a month after they were replaced
				for (const old of db.select().from(memoryAgentVersion).all())
					if (!waiting.has(old.name) && clock() - old.replacedAt >= TRASH_MS)
						await dropVersion(within, old.id);
			}),
	};
}
