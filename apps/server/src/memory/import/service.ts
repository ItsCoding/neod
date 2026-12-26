import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { type FileHandle, mkdir, open, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import {
	MEMORY_IMPORT_DEVICE,
	MEMORY_IMPORT_PART_MAX,
	MEMORY_IMPORT_ZIP_MAX,
	type MemoryChatSource,
	MemoryId,
	type MemoryImportPreview,
	type MemoryImportReceived,
	MemoryImportReport,
	type MemoryImportStatus,
	NeoError,
} from "@neo/shared";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryDevice,
	memoryProject,
	memorySession,
	setting,
} from "../../db/schema.js";
import type { DecisionLog } from "../decisions.js";
import type { Devices } from "../devices.js";
import { MemoryLater, MemoryStopped } from "../errors.js";
import { monthsBefore } from "../keep.js";
import type { RawSession, RawStore } from "../raw-store.js";
import type { Deletion } from "../remove.js";
import { SERVICE } from "./chat.js";
import type { CutChat, ReadRequest } from "./read.js";
import type { ExportReader } from "./reader.js";

// The import of web chats: one ZIP at a time, staged on neod's disk, looked through, then stored as conversations of a
// "computer" that stands for the service. What the owner deleted is known again by the list of decisions and not taken. The
// staged file holds chats as they came, secrets included: it goes as soon as the import ends, and at every start. Whatever
// ends an import (cancel, a deletion, shutdown) waits for nothing that may hang: not for the browser, not for the reader.

/** An upload of which no byte arrives for this long is given up. */
const IDLE_MS = 60_000;
/** A ZIP that waits for the owner goes after this time. */
const WAITS_MS = 24 * 3600_000;
/** What stays free on neod's disk beside an upload. */
const SPARE = 1024 ** 3;
/** The project of chats that belong nowhere, and the last report. */
const PROJECT_KEY = "memory.import.project";
const LAST_KEY = "memory.import.last";
const PROJECT_NAME = "Web chats";
const ROWS_AT_ONCE = 500;

export interface ChatImports {
	status(): MemoryImportStatus;
	/**
	 * Takes the ZIP, or its first part: `bytes` of `total`, as the browser said them. When all of it is there it is looked
	 * through. Throws `NeoError`.
	 */
	upload(
		body: AsyncIterable<Buffer>,
		bytes: number,
		total?: number,
	): Promise<MemoryImportReceived>;
	/** The next part of an upload, from byte `offset` on. Throws `NeoError`; `WrongOffset` says where it is. */
	append(
		id: string,
		offset: number,
		body: AsyncIterable<Buffer>,
		bytes: number,
	): Promise<MemoryImportReceived>;
	/** Stores the chats of the upload that was looked through. Throws `NeoError`. */
	start(id: string, project: string | null): void;
	/** Ends what runs and takes the file away. What is stored stays. */
	cancel(): Promise<void>;
	/** The owner deletes: an import that would bring that back stops. */
	deleted(what: Deletion): void;
	/** Settles when nothing runs. */
	idle(): Promise<void>;
	stop(): Promise<void>;
}

export interface ChatImportDeps {
	db: Db;
	raw: Pick<RawStore, "append">;
	/** The folder of the staged ZIP. */
	dir: string;
	reader: ExportReader;
	decisions: Pick<DecisionLog, "gone" | "state" | "begin">;
	devices: Pick<Devices, "known">;
	keepMonths(): number | null;
	/** Whether neod takes conversations now. */
	open(): boolean;
	clock: () => number;
	/** Tells the search index of rows that were stored. */
	stored(session: RawSession): void;
	/** The free bytes of the disk; tests replace it. */
	free?: (dir: string) => Promise<number>;
	/** Writes all of a chunk at `position`; tests replace it to fill the disk. */
	write?: (
		handle: FileHandle,
		chunk: Buffer,
		position: number,
	) => Promise<void>;
	/** See `IDLE_MS`; tests shorten it. */
	uploadIdleMs?: number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

type Reason = NonNullable<MemoryImportStatus["reason"]>;

interface Run {
	id: string;
	state: MemoryImportStatus["state"];
	percent: number;
	preview: MemoryImportPreview | null;
	/** What the owner chose; null: the project of web chats. */
	project: string | null;
	report: MemoryImportReport | null;
	reason: Reason | null;
	message: string | null;
	/** Set to end what runs, with why. */
	ending: Reason | null;
	/** Aborted with `ending`: what waits for the browser or the reader stops waiting. */
	abort: AbortController;
	/** The staged ZIP: one name for each upload, so that an ended one never touches the next. */
	file: string;
	total: number;
	received: number;
	/** The first part still waits for the disk to be looked at. */
	starting: boolean;
	/** The part being taken: `stop` ends that one alone, `done` resolves once it has let go of the file. */
	part?: { stop: AbortController; done: Promise<void> };
	idle?: ReturnType<typeof setTimeout>;
}

/** A part that does not start where the upload stands. */
export class WrongOffset extends NeoError {
	readonly received: number;

	constructor(received: number) {
		super("CONFLICT", "The part does not start where the upload stands");
		this.received = received;
	}
}

/** `promise`, or a rejection as soon as `signal` is aborted, whatever `promise` does. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal) {
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new Error("aborted"));
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

const writeAll = async (
	handle: FileHandle,
	chunk: Buffer,
	position: number,
) => {
	for (let done = 0; done < chunk.length; ) {
		const { bytesWritten } = await handle.write(
			chunk,
			done,
			chunk.length - done,
			position + done,
		);
		done += bytesWritten;
	}
};

const freeOn = async (path: string) => {
	const found = await statfs(path);
	return found.bavail * found.bsize;
};

const BUSY = new Set<MemoryImportStatus["state"]>([
	"uploading",
	"checking",
	"importing",
]);

export function createChatImports(deps: ChatImportDeps): ChatImports {
	const { db, raw, decisions, clock, log } = deps;
	const write = deps.write ?? writeAll;
	let run: Run | null = null;
	let work: Promise<void> = Promise.resolve();
	let forgetting: ReturnType<typeof setTimeout> | undefined;

	const discard = (current: Run) => rm(current.file, { force: true });

	const setting_ = (key: string): unknown =>
		db.select().from(setting).where(eq(setting.key, key)).get()?.value;
	const save = (key: string, value: unknown) =>
		db
			.insert(setting)
			.values({ key, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();

	const lastReport = () =>
		MemoryImportReport.safeParse(setting_(LAST_KEY)).data ?? null;

	const projectRow = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();
	/** The project of chats that belong nowhere, if it is there. */
	const webChats = () => {
		const id = MemoryId.safeParse(setting_(PROJECT_KEY)).data;
		return id === undefined ? undefined : projectRow(id);
	};
	const makeWebChats = () => {
		const have = webChats();
		if (have) return have;
		// an id that was never used: a deleted project's stays deleted
		const id = randomUUID();
		db.insert(memoryProject)
			.values({ id, name: PROJECT_NAME, createdAt: clock() })
			.run();
		save(PROJECT_KEY, id);
		return projectRow(id) as NonNullable<ReturnType<typeof projectRow>>;
	};

	/**
	 * The computer a service's chats stand under: no token, no access, never listed. The conversations table asks for one,
	 * and deleting by computer then works as for any.
	 */
	const serviceDevice = (source: MemoryChatSource) => {
		const id = MEMORY_IMPORT_DEVICE[source];
		// the first content neod holds starts the list of decisions, as the first computer does
		if (!deps.devices.known() && decisions.state() !== "ok")
			decisions.begin(clock());
		db.insert(memoryDevice)
			.values({
				id,
				name: SERVICE[source],
				platform: "import",
				tokenId: `import:${source}`,
				createdAt: clock(),
				revokedAt: clock(),
			})
			.onConflictDoNothing()
			.run();
		return id;
	};

	/** One chat into the store, and what became of it in the report. Returns why the import cannot go on. */
	async function store(
		current: Run,
		device: string,
		chat: CutChat,
		report: MemoryImportReport,
	): Promise<Reason | null> {
		if (chat.rows.length === 0) {
			report.left.empty++;
			return null;
		}
		if (decisions.gone(device, chat.key)) {
			report.left.deleted++;
			return null;
		}
		const have = db
			.select()
			.from(memorySession)
			.where(
				and(
					eq(memorySession.deviceId, device),
					eq(memorySession.externalId, chat.key),
				),
			)
			.orderBy(asc(memorySession.startedAt))
			.get();
		const months = deps.keepMonths();
		if (
			!have &&
			months !== null &&
			chat.lastAt < monthsBefore(clock(), months)
		) {
			report.left.old++;
			return null;
		}
		// a chat that is here stays where it is, whatever was chosen this time
		const project = have
			? projectRow(have.projectId)
			: current.project === null
				? makeWebChats()
				: projectRow(current.project);
		if (!project) return "deletion";
		if (project.blocked) {
			report.left.blocked++;
			return null;
		}
		const session = { id: have?.id ?? randomUUID(), projectId: project.id };
		if (!have) {
			const now = clock();
			db.insert(memorySession)
				.values({
					...session,
					deviceId: device,
					externalId: chat.key,
					startedAt: now,
					lastAt: now,
				})
				.run();
		}
		/** Asked in the same step that keeps the count: nothing lands in what was deleted meanwhile. */
		const allowed = () =>
			current.ending === null &&
			deps.open() &&
			!decisions.gone(device, chat.key) &&
			projectRow(project.id)?.blocked === false;
		const rename = () => {
			if (chat.title !== "")
				db.update(memorySession)
					.set({ title: chat.title })
					.where(eq(memorySession.id, session.id))
					.run();
		};
		try {
			let stored = 0;
			// in parts, so that others get a turn and a cancelled import ends soon
			for (let from = 0; from < chat.rows.length; from += ROWS_AT_ONCE) {
				const result = await raw.append(
					session,
					chat.rows.slice(from, from + ROWS_AT_ONCE),
					{ allowed, onStored: rename },
				);
				stored += result.stored;
				await breathe();
			}
			if (stored === 0) {
				report.unchanged++;
				if (allowed() && have && have.title !== chat.title) rename();
				return null;
			}
			if (have) report.updated++;
			else report.added++;
			report.messages += stored;
			deps.stored(session);
			return null;
		} catch (error) {
			if (error instanceof MemoryLater) return current.ending ?? "storage";
			if (!(error instanceof MemoryStopped)) throw error;
			if (current.ending) return current.ending;
			if (decisions.gone(device, chat.key)) report.left.deleted++;
			else if (projectRow(project.id)?.blocked) report.left.blocked++;
			else return projectRow(project.id) ? "storage" : "deletion";
			return null;
		} finally {
			// a session that never got a row is not one
			db.delete(memorySession)
				.where(and(eq(memorySession.id, session.id), eq(memorySession.rows, 0)))
				.run();
		}
	}

	/** A ZIP that waits does not wait forever. */
	function expire(current: Run) {
		clearTimeout(forgetting);
		forgetting = setTimeout(() => {
			if (run === current && !BUSY.has(current.state)) {
				run = null;
				void discard(current);
			}
		}, WAITS_MS);
		forgetting.unref();
	}

	/** What the reader says, until the run is ended: then it throws, also when the reader says nothing any more. */
	async function* reading(current: Run, mode: ReadRequest["mode"]) {
		const { signal } = current.abort;
		const events = deps.reader(
			{ path: current.file, mode, now: clock() },
			signal,
		);
		try {
			for (;;) {
				const next = await unlessAborted(events.next(), signal);
				if (next.done) return;
				yield next.value;
			}
		} finally {
			// not awaited: a reader that hangs holds up nobody
			void events.return(undefined).catch(() => {});
		}
	}

	async function check(current: Run) {
		for await (const event of reading(current, "check")) {
			if (event.type === "progress") current.percent = event.percent;
			else if (event.type === "refused") return refuse(current, event.message);
			else if (event.type === "done") {
				current.preview = event.preview;
				current.percent = 100;
				current.state = "ready";
				expire(current);
			}
		}
	}

	async function refuse(current: Run, message: string) {
		rmSync(current.file, { force: true });
		current.state = "refused";
		current.message = message;
	}

	async function importAll(current: Run, preview: MemoryImportPreview) {
		const report: MemoryImportReport = {
			source: preview.source,
			added: 0,
			updated: 0,
			unchanged: 0,
			messages: 0,
			attachments: preview.attachments,
			left: {
				deleted: 0,
				old: 0,
				empty: 0,
				blocked: 0,
				tooLarge: preview.tooLarge,
			},
			at: 0,
		};
		current.report = report;
		let reason: Reason | null = null;
		try {
			const device = serviceDevice(preview.source);
			for await (const event of reading(current, "import")) {
				reason = current.ending;
				// the check passed on the same file: a refusal now is a failure of neod's
				if (event.type === "refused") reason ??= "failed";
				else if (event.type === "chat" && !reason) {
					reason = await store(current, device, event.chat, report);
					current.percent = event.percent;
				}
				if (reason) break;
			}
			reason ??= current.ending;
		} catch (error) {
			if (!current.ending)
				log?.("memory: an import failed", { code: (error as Error).name });
			reason = current.ending ?? "failed";
		}
		report.at = clock();
		// gone before it says done; after a full disk or a share that left, the owner starts again without a new upload
		if (reason !== "storage") rmSync(current.file, { force: true });
		current.reason = reason;
		current.state = reason ? "stopped" : "done";
		if (!reason) current.percent = 100;
		save(LAST_KEY, report);
		if (reason === "storage") expire(current);
	}

	const background = (current: Run, task: () => Promise<void>) => {
		work = task().catch(async (error) => {
			// ended on purpose: the file is gone already
			if (current.ending) return;
			// the code or name only: a message could hold words of the file
			log?.("memory: an export could not be read", {
				code: (error as Error).name,
			});
			await refuse(
				current,
				"This file could not be read. It may be too large. Nothing was imported.",
			).catch(() => {});
		});
	};

	const end = (reason: Reason) => {
		const current = run;
		if (!current) return;
		current.ending = reason;
		clearTimeout(current.idle);
		current.abort.abort();
		// at once, in every state: whoever deletes finds the file gone
		rmSync(current.file, { force: true });
		// an import that runs says afterwards what it did
		if (current.state !== "importing") run = null;
	};

	/** No byte for too long: the browser is gone, though nothing said so. */
	const giveUp = (current: Run) => {
		if (run !== current || current.state !== "uploading") return;
		current.state = "refused";
		current.message =
			"The upload stopped: nothing arrived for a minute. Nothing was imported.";
		current.abort.abort();
		rmSync(current.file, { force: true });
	};

	/** Takes one request's bytes, as the only one that writes to the file while it does. */
	async function receive(
		current: Run,
		body: AsyncIterable<Buffer>,
		bytes: number,
	): Promise<MemoryImportReceived> {
		const stop = new AbortController();
		let release = () => {};
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		current.part = { stop, done };
		current.starting = false;
		try {
			return await takePart(current, body, bytes, stop.signal);
		} finally {
			current.part = undefined;
			release();
		}
	}

	/** One part into the staged file; the last one starts the look through it. */
	async function takePart(
		current: Run,
		body: AsyncIterable<Buffer>,
		bytes: number,
		/** Aborted when the same part arrives again. */
		replaced: AbortSignal,
	): Promise<MemoryImportReceived> {
		const ended = current.abort.signal;
		const signal = AbortSignal.any([ended, replaced]);
		const offset = current.received;
		const last = offset + bytes;
		const source = body[Symbol.asyncIterator]();
		const cancelled = async () => {
			// the file may have been made again after it was removed
			await discard(current);
			return new NeoError("CONFLICT", "The upload was cancelled");
		};
		let handle: FileHandle | undefined;
		current.idle?.refresh();
		try {
			handle = await open(current.file, offset === 0 ? "w" : "r+", 0o600);
			// ended while the file was opened
			if (signal.aborted) throw new Error("aborted");
			let at = offset;
			for (;;) {
				const next = await unlessAborted(source.next(), signal);
				if (next.done) break;
				const chunk = next.value;
				if (at + chunk.length > last)
					throw new NeoError("INVALID", "The file is larger than it was said");
				await write(handle, chunk, at);
				at += chunk.length;
				current.percent = Math.floor((at * 100) / current.total);
				current.idle?.refresh();
			}
			if (at !== last) throw new NeoError("INVALID", "The upload was cut off");
		} catch (error) {
			if (signal.aborted) {
				// the request still waits for bytes: it ends with its stream
				(body as { destroy?: () => void }).destroy?.();
				void source.return?.()?.catch(() => {});
				if (ended.aborted) throw await cancelled();
				// what this request wrote goes: the other one writes it
				await handle?.truncate(offset);
				throw new NeoError("CONFLICT", "The part was sent again");
			}
			const code = (error as NodeJS.ErrnoException).code;
			const full = code === "ENOSPC" || code === "EDQUOT";
			// a part that was cut off can be sent again; a whole file that was, not
			if (!full && bytes < current.total && handle) {
				await handle.truncate(offset);
				current.percent = Math.floor((offset * 100) / current.total);
				current.idle?.refresh();
			} else {
				clearTimeout(current.idle);
				await discard(current);
				if (run === current) run = null;
			}
			if (full)
				throw new NeoError(
					"UNAVAILABLE",
					"There is not enough free space on neod for this file",
				);
			if (error instanceof NeoError) throw error;
			throw new NeoError("INVALID", "The upload was cut off");
		} finally {
			await handle?.close();
		}
		// ended while the file was closed
		if (ended.aborted) throw await cancelled();
		current.received = last;
		const received = { id: current.id, received: last };
		if (last < current.total) {
			current.idle?.refresh();
			return received;
		}
		clearTimeout(current.idle);
		current.state = "checking";
		current.percent = 0;
		background(current, () => check(current));
		return received;
	}

	/** The size of one request: all of the file, or a part of it. */
	const sized = (bytes: number, total: number) => {
		if (bytes <= 0) throw new NeoError("INVALID", "The file is empty");
		if (bytes < total && bytes > MEMORY_IMPORT_PART_MAX)
			throw new NeoError("INVALID", "The part is too large");
	};
	const taking = () => {
		if (!deps.open())
			throw new NeoError("CONFLICT", "Neod takes nothing into Memory now");
	};

	return {
		status() {
			if (!run)
				return {
					state: "idle",
					id: null,
					percent: 0,
					preview: null,
					project: null,
					report: lastReport(),
					reason: null,
					message: null,
				};
			const { id, state, percent, preview, project, reason, message } = run;
			return {
				id,
				state,
				percent,
				preview,
				project,
				report: run.report && { ...run.report },
				reason,
				message,
			};
		},

		async upload(body, bytes, total = bytes) {
			if (run && BUSY.has(run.state))
				throw new NeoError("CONFLICT", "An import is running");
			taking();
			sized(bytes, total);
			if (bytes > total)
				throw new NeoError("INVALID", "The file is larger than it was said");
			if (total > MEMORY_IMPORT_ZIP_MAX)
				throw new NeoError("INVALID", "The file is too large");
			const id = randomUUID();
			const current: Run = {
				id,
				state: "uploading",
				percent: 0,
				preview: null,
				project: null,
				report: null,
				reason: null,
				message: null,
				ending: null,
				abort: new AbortController(),
				file: join(deps.dir, `${id}.zip`),
				total,
				received: 0,
				starting: true,
			};
			const before = run;
			run = current;
			clearTimeout(forgetting);
			try {
				await mkdir(deps.dir, { recursive: true, mode: 0o700 });
				if (before) await discard(before);
				if ((await (deps.free ?? freeOn)(deps.dir)) < total + SPARE)
					throw new NeoError(
						"UNAVAILABLE",
						"There is not enough free space on neod for this file",
					);
				if (current.abort.signal.aborted)
					throw new NeoError("CONFLICT", "The upload was cancelled");
			} catch (error) {
				if (run === current) run = null;
				throw error;
			}
			current.idle = setTimeout(
				() => giveUp(current),
				deps.uploadIdleMs ?? IDLE_MS,
			);
			current.idle.unref();
			return receive(current, body, bytes);
		},

		async append(id, offset, body, bytes) {
			const uploading = () => {
				if (!run || run.id !== id || run.state !== "uploading")
					throw new NeoError("NOT_FOUND", "No such upload");
				if (offset !== run.received) throw new WrongOffset(run.received);
				return run;
			};
			let current = uploading();
			taking();
			if (current.starting)
				throw new NeoError("CONFLICT", "A part is being received");
			sized(bytes, current.total);
			if (offset + bytes > current.total)
				throw new NeoError("INVALID", "The file is larger than it was said");
			// the same part again while the one before still waits for bytes: its connection went silent, and it gives way
			while (current.part) {
				current.idle?.refresh();
				current.part.stop.abort();
				await current.part.done;
				current = uploading();
			}
			return receive(current, body, bytes);
		},

		start(id, project) {
			const current = run;
			const preview = current?.preview;
			if (
				!current ||
				current.id !== id ||
				!preview ||
				(current.state !== "ready" &&
					!(current.state === "stopped" && current.reason === "storage"))
			)
				throw new NeoError("CONFLICT", "There is no upload ready to import");
			taking();
			const target = project === null ? webChats() : projectRow(project);
			if (project !== null && !target)
				throw new NeoError("NOT_FOUND", "No such project");
			if (target?.blocked)
				throw new NeoError("CONFLICT", "This project is blocked");
			clearTimeout(forgetting);
			Object.assign(current, {
				state: "importing",
				percent: 0,
				project,
				reason: null,
				ending: null,
				abort: new AbortController(),
			});
			background(current, () => importAll(current, preview));
		},

		async cancel() {
			end("cancelled");
			await work;
		},

		deleted(what) {
			if (!run) return;
			if ("forget" in what) {
				const target = run.project ?? webChats()?.id;
				if (run.state === "importing" && what.forget === target)
					end("deletion");
				return;
			}
			const service = run.preview && MEMORY_IMPORT_DEVICE[run.preview.source];
			if (
				what.by === "everything" ||
				// old chats it has not stored yet would arrive after the deletion
				(what.by === "age" && run.state === "importing") ||
				(what.by === "device" && what.device === service) ||
				(what.by === "project" &&
					run.state === "importing" &&
					(what.devices
						? what.devices.includes(service as string)
						: what.project === (run.project ?? webChats()?.id)))
			)
				end("deletion");
		},

		idle: () => work,

		async stop() {
			clearTimeout(forgetting);
			end("cancelled");
			await work;
		},
	};
}
