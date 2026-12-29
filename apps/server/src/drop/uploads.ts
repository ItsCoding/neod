import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	CHUNK_MAX_BYTES,
	type DropItemView,
	type DropOrigin,
	UploadBeginInput,
} from "@neo/shared";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropItem, dropLink, dropRoom, dropUpload } from "../db/schema.js";
import { DropError } from "./errors.js";
import type { DropEvents } from "./events.js";
import { looksLikeImage } from "./image.js";
import { normaliseName, normaliseRelPath, sanitiseName } from "./names.js";
import type { DropStorage } from "./storage.js";
import {
	type DropItemRow,
	newDropId,
	originColumns,
	toItemView,
} from "./view.js";

/** Open uploads one owner (the owner, a link, a room) may have at once: zero-byte uploads reserve no quota, this bounds them. */
const MAX_OPEN_PER_OWNER = 200;

type Who = "owner" | "guest";
type UploadRow = typeof dropUpload.$inferSelect;

/** One file of an upload and where its bytes start in the concatenation the chunks make. */
interface Slot {
	path: string;
	size: number;
	start: number;
}

/**
 * A commit of an upload up to this size finishes inside the request. Every commit is a copy now (the staging folder and the Drop
 * root are two folders of the file process, so nothing can be renamed from one to the other), so a bigger one on a local target
 * goes on in the background like a NAS copy does.
 */
const INLINE_COMMIT_BYTES = 64 * 1024 * 1024;
/** The owner of every upload the panel makes. (Links and rooms have their own: `link:<id>`, `room:<id>`.) */
export const OWNER_UPLOADS = "owner";
/** The size of the chunks `ingestFiles` cuts the bytes into. */
const INGEST_CHUNK_BYTES = 8 * 1024 * 1024;

/** What a commit may be told besides the origin and the expiry. */
export interface CommitOptions {
	/** A frozen copy for a link: not in the history, no `item.added` event. */
	hidden?: boolean;
}

export interface DropUploadsDeps {
	db: Db;
	storage: DropStorage;
	events: DropEvents;
	clock: () => number;
	/** Commits above this many bytes run in the background (default 64 MiB). */
	inlineCommitBytes?: number;
	/** Where a step that fails in the background says so (nothing in the background may throw). */
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/** Why nothing new is taken right now (neod is about to restart), or null. */
	held?: () => string | null;
}

const FILES = "files";
/** The owners of guests' uploads (`link:<id>`, `room:<id>`). */
const GUEST_OWNER = /^(link|room):/;
/** A guest's unfinished upload that has not gained `GUEST_GAIN_BYTES` (or the rest of it) for this long is given up. */
const GUEST_IDLE_MS = 15 * 60 * 1000;
const GUEST_GAIN_BYTES = 1024 * 1024;
/** A guest's own earlier upload that has not moved for this long is given up when they begin another. */
const OWN_QUIET_MS = 60 * 1000;

const errorName = (error: unknown) =>
	error instanceof Error ? error.name : "unknown";

interface CommitJob {
	owner: string;
	state: "committing" | "done" | "failed";
	itemId: string;
	at: number;
	item?: DropItemView;
	error?: string;
}

/** What `commitInBackground` says: the item exists, or its move is running. */
export type CommitResult =
	{ state: "done"; item: DropItemView } | { state: "committing" };

export type UploadStatus =
	| { state: "open"; received: number }
	| { state: "committing" }
	| { state: "done"; item: DropItemView }
	| { state: "failed"; error: string };

/** A full local disk is a quota-type refusal with a plain sentence, not an anonymous 500. */
function diskFull(error: unknown): unknown {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOSPC" || code === "EDQUOT") {
		return new DropError(
			"quota",
			"The disk of the neod host is full, this upload cannot go on",
		);
	}
	return error;
}

/**
 * Resumable uploads. An upload is one file or one folder; its bytes arrive in chunks (at most 50 MiB, each with its SHA-256) that
 * together are the files' bytes in the declared order. Every chunk is written straight to its final place in the staging folder,
 * so a folder is never copied twice; `received` only moves forward when a whole chunk was verified, and whatever a failed or
 * interrupted chunk left behind is cut off before the next one starts.
 */
export class DropUploads {
	private readonly busy = new Set<string>();
	/** Moves to a NAS that run (or ran) in the background, by upload id. In memory: a restart leaves an open upload to ask again. */
	private readonly jobs = new Map<string, CommitJob>();
	/** When each open upload last moved (begun, or bytes of it kept). In memory: after a restart it counts from the start. */
	private readonly moved = new Map<string, number>();
	/** When each open upload last gained enough to count, and how much it had then. In memory, like `moved`. */
	private readonly gained = new Map<string, { at: number; received: number }>();
	/** Which guest began an open upload. In memory: a restart ends every guest's way in anyway. */
	private readonly holders = new Map<string, string>();
	private readonly startedAt: number;

	constructor(private readonly deps: DropUploadsDeps) {
		this.startedAt = deps.clock();
	}

	/**
	 * Gives up guests' unfinished uploads that have gained less than 1 MiB (or less than the rest of them) for 15 minutes, so
	 * that the room they hold is free: those of one link or room (`owner`), or all. With `holder`, that guest's own are given
	 * up after a minute without bytes, for the one they are about to begin. The owner's uploads are not touched.
	 */
	async releaseIdle(owner?: string, holder?: string): Promise<void> {
		const now = this.deps.clock();
		const open = this.deps.db
			.select({
				id: dropUpload.id,
				owner: dropUpload.owner,
				createdAt: dropUpload.createdAt,
			})
			.from(dropUpload)
			.where(isNull(dropUpload.committedAt))
			.all()
			.filter((row) =>
				owner === undefined ? GUEST_OWNER.test(row.owner) : row.owner === owner,
			);
		for (const row of open) {
			const since = Math.max(row.createdAt, this.startedAt);
			const own = holder !== undefined && this.holders.get(row.id) === holder;
			const idle = own
				? now - (this.moved.get(row.id) ?? since) >= OWN_QUIET_MS
				: now - (this.gained.get(row.id)?.at ?? since) >= GUEST_IDLE_MS;
			if (!idle) continue;
			// one that is being written right now is moving: `abort` refuses it
			await this.abort(row.id, row.owner).catch(() => {});
		}
	}

	/** Whether an open upload has kept no byte for `ms`, with none being received or finished right now. */
	stalled(id: string, createdAt: number, ms: number): boolean {
		if (this.busy.has(id)) return false;
		const since = this.moved.get(id) ?? Math.max(createdAt, this.startedAt);
		return this.deps.clock() - since >= ms;
	}

	/** Whether this guest has an unfinished upload. */
	private holds(holder: string): boolean {
		for (const [id, of] of this.holders) {
			if (of !== holder) continue;
			const row = this.deps.db
				.select({ committedAt: dropUpload.committedAt })
				.from(dropUpload)
				.where(eq(dropUpload.id, id))
				.get();
			if (row && row.committedAt === null) return true;
			this.untrack(id);
		}
		return false;
	}

	/** Forgets what is kept in memory about an upload that is no longer open. */
	private untrack(id: string): void {
		this.moved.delete(id);
		this.gained.delete(id);
		this.holders.delete(id);
	}

	/**
	 * `admit` is called in the same synchronous step that checks the quota and inserts the row (no `await` between): it throws to
	 * refuse. An upload-only link uses it for its cap, which it reads from the rows of the uploads that are open (the room an
	 * upload holds is its row: it ends when the row does).
	 */
	async begin(
		owner: string,
		input: UploadBeginInput,
		who: Who,
		admit?: () => void,
		holder?: string,
	): Promise<{ id: string; chunkBytes: number }> {
		this.takesNew();
		const parsed = UploadBeginInput.safeParse(input);
		if (!parsed.success) {
			throw new DropError("bad-input", "That upload is not valid");
		}
		const slots = slotsOf(parsed.data);
		const name = normaliseName(parsed.data.name);
		const id = newDropId();
		// The local disk the upload is staged on must have room for it (the disk also holds neo's own state).
		await this.deps.storage.assertStagingSpace(parsed.data.size);
		// The folder first (it needs I/O); then the check and the reservation in one step with no `await` in it, so that parallel
		// calls cannot all pass the check before the first has reserved its room.
		const stagingDir = await this.deps.storage.stagingDir(id);
		try {
			this.reserve(
				owner,
				who,
				parsed.data.size,
				{
					id,
					kind: parsed.data.kind,
					name,
					declaredSize: parsed.data.size,
					relPaths: slots.map(({ path, size }) => ({ path, size })),
					stagingDir,
				},
				() => {
					// the size first: "no room left" says more than "one at a time"
					admit?.();
					if (holder !== undefined && this.holds(holder)) {
						throw new DropError("taken", "One file at a time");
					}
				},
			);
			this.moved.set(id, this.deps.clock());
			this.gained.set(id, { at: this.deps.clock(), received: 0 });
			if (holder !== undefined) this.holders.set(id, holder);
		} catch (error) {
			await this.deps.storage.removeStaging(stagingDir).catch(() => {});
			throw error;
		}
		return { id, chunkBytes: CHUNK_MAX_BYTES };
	}

	/**
	 * Appends one chunk at `offset`. Refused: an offset other than what the server has (409, `received` says where to go on), a
	 * chunk over 50 MiB or past the declared size (413), a SHA-256 that does not match the bytes (422). A refused chunk leaves
	 * `received` and the files as they were.
	 */
	async chunk(
		id: string,
		owner: string,
		offset: number,
		body: AsyncIterable<Uint8Array>,
		sha256: string,
	): Promise<{ received: number }> {
		this.takesNew();
		const row = this.open(id, owner);
		const fail = (reason: "offset" | "too-large" | "checksum", text: string) =>
			new DropError(reason, text, { received: row.received });
		if (!/^[0-9a-f]{64}$/i.test(sha256)) {
			throw new DropError("bad-input", "The SHA-256 of the chunk is missing");
		}
		if (!Number.isSafeInteger(offset) || offset < 0) {
			throw new DropError("bad-input", "Bad offset");
		}
		if (this.busy.has(id)) {
			throw fail("offset", "Another chunk of this upload is still arriving");
		}
		if (offset !== row.received) {
			throw fail(
				"offset",
				`The server has ${row.received} bytes of this upload`,
			);
		}
		this.busy.add(id);
		try {
			const placed = place(row.relPaths ?? []);
			const window = windowOf(placed, row.received);
			await this.deps.storage.stagedEnsure(row.stagingDir);
			// What an earlier chunk that failed left in the files goes first.
			await this.cutBack(row, window);
			const hash = createHash("sha256");
			let got = 0;
			// The bytes are counted and hashed on their way to the file process; a chunk that breaks a rule ends the request there.
			async function* checked(): AsyncGenerator<Uint8Array> {
				for await (const piece of body) {
					const buf = Buffer.from(
						piece.buffer,
						piece.byteOffset,
						piece.byteLength,
					);
					got += buf.length;
					if (got > CHUNK_MAX_BYTES) {
						throw fail("too-large", "That chunk is larger than 50 MiB");
					}
					if (row.received + got > row.declaredSize) {
						throw fail("too-large", "That chunk goes past the declared size");
					}
					hash.update(buf);
					yield buf;
				}
			}
			try {
				await this.deps.storage.stagedWrite(
					row.stagingDir,
					row.received,
					window,
					checked(),
				);
			} catch (error) {
				await this.cutBack(row, window).catch(() => {});
				throw diskFull(error);
			}
			if (hash.digest("hex") !== sha256.toLowerCase()) {
				await this.cutBack(row, window).catch(() => {});
				throw fail("checksum", "The chunk does not match its SHA-256");
			}
			const received = row.received + got;
			this.deps.db
				.update(dropUpload)
				.set({ received })
				.where(eq(dropUpload.id, id))
				.run();
			// only bytes that were kept: a refused or empty chunk, sent again and again, holds nothing
			if (got > 0) this.progress(id, row, received);
			return { received };
		} finally {
			this.busy.delete(id);
		}
	}

	/** Bytes of an upload were kept: it moved, and it counts as progress once they are enough. */
	private progress(
		id: string,
		row: { received: number; declaredSize: number; createdAt: number },
		received: number,
	): void {
		const now = this.deps.clock();
		this.moved.set(id, now);
		const mark = this.gained.get(id) ?? {
			at: Math.max(row.createdAt, this.startedAt),
			received: row.received,
		};
		const enough = Math.min(GUEST_GAIN_BYTES, row.declaredSize - mark.received);
		this.gained.set(
			id,
			received - mark.received >= enough ? { at: now, received } : mark,
		);
	}

	/**
	 * A file that arrives in one piece, without a declared size (the inbox of the iPhone Shortcut): it is written to staging,
	 * counted as it comes, and committed at the end. The room it may take is promised from the start, up to `maxBytes` and what
	 * the quota has left; a file that does not fit is refused (413) and leaves nothing behind.
	 */
	async ingest(
		owner: string,
		who: Who,
		origin: DropOrigin,
		input: {
			name: string;
			body: AsyncIterable<Uint8Array>;
			maxBytes: number;
			expiresAt?: number | null;
		},
	): Promise<DropItemView> {
		this.takesNew();
		const name = normaliseName(sanitiseName(input.name));
		const id = newDropId();
		{
			// At most what the quota still has room for will be staged.
			const { usedBytes, quotaBytes } = this.deps.storage.usage();
			await this.deps.storage.assertStagingSpace(
				Math.min(input.maxBytes, Math.max(0, quotaBytes - usedBytes)),
			);
		}
		const stagingDir = await this.deps.storage.stagingDir(id);
		let reserve: number;
		try {
			// What the file may take: up to `maxBytes`, and what the quota has left (guests: less the owner's 10 %).
			const { usedBytes, quotaBytes } = this.deps.storage.usage();
			const free =
				quotaBytes - usedBytes - (who === "guest" ? quotaBytes * 0.1 : 0);
			reserve = Math.max(0, Math.min(input.maxBytes, Math.floor(free)));
			this.reserve(owner, who, 0, {
				id,
				kind: "image",
				name,
				declaredSize: reserve,
				relPaths: [{ path: name, size: reserve }],
				stagingDir,
			});
		} catch (error) {
			await this.deps.storage.removeStaging(stagingDir).catch(() => {});
			throw error;
		}
		this.busy.add(id);
		try {
			let got = 0;
			const counted = async function* (): AsyncGenerator<Uint8Array> {
				for await (const piece of input.body) {
					got += piece.length;
					if (got > reserve) {
						throw reserve >= input.maxBytes
							? new DropError("too-large", "That file is too large")
							: new DropError("quota", "There is not enough room left in Drop");
					}
					yield piece;
				}
			};
			try {
				await this.deps.storage.stagedCreate(stagingDir, name, counted());
			} catch (error) {
				throw diskFull(error);
			}
			this.deps.db
				.update(dropUpload)
				.set({
					declaredSize: got,
					received: got,
					relPaths: [{ path: name, size: got }],
				})
				.where(eq(dropUpload.id, id))
				.run();
		} catch (error) {
			this.busy.delete(id);
			this.deps.db.delete(dropUpload).where(eq(dropUpload.id, id)).run();
			await this.deps.storage.removeStaging(stagingDir).catch(() => {});
			throw error;
		}
		this.busy.delete(id);
		try {
			return await this.commit(id, owner, origin, input.expiresAt ?? null);
		} catch (error) {
			await this.discardIngest(id, stagingDir);
			throw error;
		}
	}

	/**
	 * Finishes an upload: every byte is there (for a folder, every file with its size), the files move to `items/<id>/` and the
	 * item exists. A guest item expires at `expiresAt`; an owner item is kept until deleted. Returns when the item exists, however
	 * long the move takes (the inbox waits for it; the panel's route uses `commitInBackground`).
	 */
	async commit(
		id: string,
		owner: string,
		origin: DropOrigin,
		expiresAt: number | null,
		options: CommitOptions = {},
	): Promise<DropItemView> {
		this.takesNew();
		const row = this.prepareCommit(id, owner);
		try {
			return await this.finishCommit(
				row,
				origin,
				expiresAt,
				row.itemId ?? newDropId(),
				options,
			);
		} catch (error) {
			this.touch(id);
			throw error;
		} finally {
			this.busy.delete(id);
		}
	}

	/** A commit that failed can be asked again: the upload counts as moved just now, not as given up. */
	private touch(id: string): void {
		this.moved.set(id, this.deps.clock());
	}

	/** Refuses (QUOTA) a copy of `bytes` the owner has no room for, before anything is read. `ingestFiles` asks again. */
	async assertFits(bytes: number): Promise<void> {
		await this.deps.storage.assertStagingSpace(bytes);
		this.deps.storage.assertRoom(bytes, "owner");
	}

	/**
	 * Puts files that neo itself reads (a file or folder of the Files app) into Drop as one item: the bytes are cut into chunks of
	 * 8 MiB and go through `begin`, `chunk` and `commit`, so the quota, the staging room and every rule of an upload apply. `files`
	 * is in the order the bytes are sent; `open` gives the bytes of one file (exactly `size` of them: a file that changed while it
	 * was read fails the copy). The upload is aborted when anything fails. `onProgress` is told the bytes copied so far.
	 */
	async ingestFiles(
		owner: string,
		who: Who,
		origin: DropOrigin,
		input: {
			name: string;
			kind: "file" | "folder";
			files: {
				path: string;
				size: number;
				open: () => AsyncIterable<Uint8Array>;
			}[];
			hidden?: boolean;
			expiresAt?: number | null;
			onProgress?: (copied: number) => void;
		},
	): Promise<DropItemView> {
		const total = input.files.reduce((sum, file) => sum + file.size, 0);
		const { id } = await this.begin(
			owner,
			{
				name: input.name,
				size: total,
				kind: input.kind,
				...(input.kind === "folder"
					? {
							relPaths: input.files.map(({ path, size }) => ({ path, size })),
						}
					: {}),
			},
			who,
		);
		try {
			let offset = 0;
			let pending: Buffer[] = [];
			let pendingBytes = 0;
			const flush = async () => {
				if (pendingBytes === 0) return;
				const data = Buffer.concat(pending, pendingBytes);
				pending = [];
				pendingBytes = 0;
				await this.chunk(
					id,
					owner,
					offset,
					(async function* () {
						yield data;
					})(),
					createHash("sha256").update(data).digest("hex"),
				);
				offset += data.length;
				input.onProgress?.(offset);
			};
			for (const file of input.files) {
				let got = 0;
				for await (const piece of file.open()) {
					got += piece.length;
					if (got > file.size) {
						throw new DropError("bad-input", "A file grew while it was copied");
					}
					pending.push(
						Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength),
					);
					pendingBytes += piece.length;
					if (pendingBytes >= INGEST_CHUNK_BYTES) await flush();
				}
				if (got !== file.size) {
					throw new DropError(
						"bad-input",
						"A file changed while it was copied",
					);
				}
			}
			await flush();
			return await this.commit(id, owner, origin, input.expiresAt ?? null, {
				hidden: input.hidden === true,
			});
		} catch (error) {
			await this.abort(id, owner).catch(() => {});
			throw error;
		}
	}

	/**
	 * Like `commit`, but a move that takes long does not hold the request: on a NAS target (the files are copied there, which
	 * takes as long as the NAS needs) it returns `committing` at once and goes on in the background. `status` tells when the item
	 * exists (`done`) or the copy failed (`failed`: nothing was left on the NAS, the upload is still open and `commit` may be
	 * asked again). A local target is a rename, finished before this returns. Asking again while it runs says `committing` again.
	 * `onDone` is called with the item once it exists, in the background case too; if it throws, that is logged and the item
	 * stays (nothing of the background job may reject unhandled).
	 */
	async commitInBackground(
		id: string,
		owner: string,
		origin: DropOrigin,
		expiresAt: number | null,
		onDone?: (item: DropItemView) => void,
	): Promise<CommitResult> {
		const job = this.jobs.get(id);
		if (job && job.owner === owner) {
			if (job.state === "done" && job.item) {
				return { state: "done", item: job.item };
			}
			if (job.state === "committing") return { state: "committing" };
			this.jobs.delete(id);
		}
		this.takesNew();
		const row = this.prepareCommit(id, owner);
		let remote: boolean;
		let nas = false;
		try {
			const { kind } = await this.deps.storage.root();
			nas = kind === "nas";
			remote =
				kind !== "local" ||
				row.declaredSize > (this.deps.inlineCommitBytes ?? INLINE_COMMIT_BYTES);
		} catch (error) {
			this.busy.delete(id);
			throw error;
		}
		// A retry writes to the folder the earlier attempt recorded (its leftovers are removed first).
		const itemId = row.itemId ?? newDropId();
		const announce = (item: DropItemView) => {
			try {
				onDone?.(item);
			} catch (error) {
				this.deps.log?.("drop: after a commit, recording it failed", {
					name: errorName(error),
				});
			}
		};
		if (!remote) {
			try {
				const item = await this.finishCommit(row, origin, expiresAt, itemId);
				announce(item);
				return { state: "done", item };
			} finally {
				this.busy.delete(id);
			}
		}
		const entry: CommitJob = {
			owner,
			state: "committing",
			itemId,
			at: this.deps.clock(),
		};
		this.jobs.set(id, entry);
		void this.finishCommit(row, origin, expiresAt, itemId)
			.then(
				(item) => {
					entry.state = "done";
					entry.item = item;
					announce(item);
				},
				(error: unknown) => {
					this.touch(id);
					entry.state = "failed";
					entry.error =
						error instanceof DropError
							? error.message
							: nas
								? "The copy to the NAS failed"
								: "The upload could not be saved";
				},
			)
			.finally(() => this.busy.delete(id))
			.catch((error: unknown) => {
				this.deps.log?.("drop: a background commit failed", {
					name: errorName(error),
				});
			});
		return { state: "committing" };
	}

	/** Where an upload is: still open, being moved to the NAS, done (with its item) or failed (with the reason). */
	status(id: string, owner: string): UploadStatus {
		const job = this.jobs.get(id);
		if (job && job.owner === owner) {
			if (job.state === "done" && job.item) {
				return { state: "done", item: job.item };
			}
			if (job.state === "failed") {
				return { state: "failed", error: job.error ?? "The copy failed" };
			}
			return { state: "committing" };
		}
		const row = this.open(id, owner);
		return { state: "open", received: row.received };
	}

	/** A chunk is being received, or an upload is being finished or moved: a restart would cut it off. */
	underWay(): boolean {
		return this.busy.size > 0;
	}

	/** Whether `itemId` is the folder of a move to the NAS that is still running (the clean-up must leave it alone). */
	copying(itemId: string): boolean {
		for (const job of this.jobs.values()) {
			if (job.state === "committing" && job.itemId === itemId) return true;
		}
		return false;
	}

	/** Whether `itemId` is the recorded item folder of an upload that is still open (its leftovers go by `removeLeftovers`). */
	isRecorded(itemId: string): boolean {
		return (
			this.deps.db
				.select({ id: dropUpload.id })
				.from(dropUpload)
				.where(
					and(eq(dropUpload.itemId, itemId), isNull(dropUpload.committedAt)),
				)
				.get() !== undefined
		);
	}

	/**
	 * Removes what failed or abandoned commits left: the recorded item folder of every open upload that is not being written or
	 * committed right now (a copy to a NAS that failed halfway, or that a restart of neo cut off). Only ids neo recorded before it
	 * wrote are removed, never a name read from the Drop folder. The upload stays open, so it can be committed again (which
	 * copies it anew). Returns how many folders were there and removed; one that cannot be removed now is tried again next time.
	 */
	async removeLeftovers(): Promise<number> {
		const rows = this.deps.db
			.select()
			.from(dropUpload)
			.where(isNull(dropUpload.committedAt))
			.all()
			.filter((row) => row.itemId !== null && !this.busy.has(row.id));
		// Marked busy before the first `await`: a commit, a chunk or an abort of these waits (409) until its folder is gone.
		for (const row of rows) this.busy.add(row.id);
		let removed = 0;
		for (const row of rows) {
			try {
				if (await this.deps.storage.removeItemFolder(row.itemId as string)) {
					removed++;
				}
				this.deps.db
					.update(dropUpload)
					.set({ itemId: null })
					.where(eq(dropUpload.id, row.id))
					.run();
			} catch (error) {
				this.deps.log?.("drop: a failed commit's folder could not be removed", {
					name: errorName(error),
				});
			} finally {
				this.busy.delete(row.id);
			}
		}
		return removed;
	}

	/** The upload is open, belongs to `owner`, is not being written, and has every byte; it is then marked busy. */
	private prepareCommit(id: string, owner: string): UploadRow {
		const row = this.open(id, owner);
		if (this.busy.has(id)) {
			throw new DropError(
				"offset",
				"A chunk of this upload is still arriving",
				{
					received: row.received,
				},
			);
		}
		if (row.received !== row.declaredSize) {
			throw new DropError(
				"incomplete",
				`${row.received} of ${row.declaredSize} bytes arrived`,
				{ received: row.received },
			);
		}
		this.busy.add(id);
		return row;
	}

	private async finishCommit(
		row: UploadRow,
		origin: DropOrigin,
		expiresAt: number | null,
		itemId: string,
		options: CommitOptions = {},
	): Promise<DropItemView> {
		const id = row.id;
		const slots = row.relPaths ?? [];
		const filesDir = join(row.stagingDir, FILES);
		await this.deps.storage.stagedEnsure(row.stagingDir);
		await this.deps.storage.stagedVerify(row.stagingDir, slots);
		const isFolder = row.kind === "folder";
		const first = slots[0];
		let kind = row.kind as DropItemView["kind"];
		if (kind === "image" && first) {
			const head = await this.deps.storage.stagedHead(
				row.stagingDir,
				first.path,
				16,
			);
			kind = looksLikeImage(head) ? "image" : "file";
		}
		const base = `items/${itemId}`;
		// What an earlier attempt of this commit left in its recorded folder goes first (it is neo's: the id was recorded before
		// that attempt wrote). Then the folder this attempt writes is recorded before anything is written, so that whatever a crash
		// or a failed copy leaves there can be found and removed by its id.
		if (row.itemId) await this.deps.storage.removeItemFolder(row.itemId);
		await this.deps.storage.assertDiskSpace();
		this.deps.db
			.update(dropUpload)
			.set({ itemId })
			.where(eq(dropUpload.id, id))
			.run();
		await this.deps.storage.commitInto(filesDir, base);
		const now = this.deps.clock();
		const guest = origin.by === "guest";
		const inserted: DropItemRow = {
			id: itemId,
			kind,
			name: row.name,
			size: row.declaredSize,
			relPath: isFolder ? base : `${base}/${first?.path ?? row.name}`,
			text: null,
			...originColumns(origin),
			createdAt: now,
			kept: !guest,
			expiresAt: guest ? expiresAt : null,
			deletedAt: null,
			fileCount: isFolder ? slots.length : null,
			hidden: options.hidden === true,
		};
		try {
			// One step: the item exists and the upload stops counting, or neither. An upload through a link moves its bytes from
			// "open" (the room its row holds) to "taken" (`used_bytes` of the link) in the same step, so the link never counts
			// them twice and never none.
			this.deps.db.transaction((tx) => {
				tx.insert(dropItem).values(inserted).run();
				tx.update(dropUpload)
					.set({ committedAt: now })
					.where(eq(dropUpload.id, id))
					.run();
				if (guest && origin.linkId !== undefined && !inserted.hidden) {
					tx.update(dropLink)
						.set({
							usedBytes: sql`${dropLink.usedBytes} + ${row.declaredSize}`,
						})
						.where(eq(dropLink.id, origin.linkId))
						.run();
				}
				// The same for a guest's upload into a room: from "open" to "taken" in the step that makes the item.
				if (guest && origin.roomId !== undefined && !inserted.hidden) {
					tx.update(dropRoom)
						.set({
							usedBytes: sql`${dropRoom.usedBytes} + ${row.declaredSize}`,
						})
						.where(eq(dropRoom.id, origin.roomId))
						.run();
				}
			});
		} catch (error) {
			// No row: the staged files stay (the commit only copied them) so that the commit can be asked again. The copy goes (if
			// it cannot be removed now, the recorded folder is what a retry or the clean-up removes).
			await this.deps.storage.remove(base).catch(() => {});
			throw error;
		}
		this.untrack(id);
		// The item exists: only now do the staged bytes go (a copy leaves them, so a failed commit can be asked again).
		await this.deps.storage.removeStaging(row.stagingDir).catch(() => {});
		const view = toItemView(inserted);
		// `DropEvents` guards every listener: one that throws cannot make this commit look failed.
		this.deps.events.emit("upload.committed", id, view.id);
		if (!inserted.hidden) this.deps.events.emit("item.added", view);
		return view;
	}

	/** Drops an upload and its staging folder. */
	/**
	 * Aborts every unfinished upload of `owner` (a link or a room that lets nobody in any more who had begun one): the room
	 * they held is free again. One that is being written right now stays; it ends like any upload that stops.
	 */
	async abortAll(owner: string): Promise<void> {
		const open = this.deps.db
			.select({ id: dropUpload.id })
			.from(dropUpload)
			.where(and(eq(dropUpload.owner, owner), isNull(dropUpload.committedAt)))
			.all();
		for (const { id } of open) await this.abort(id, owner).catch(() => {});
	}

	async abort(id: string, owner: string): Promise<void> {
		const row = this.open(id, owner);
		if (this.busy.has(id)) {
			throw new DropError(
				"offset",
				"A chunk of this upload is still arriving",
				{
					received: row.received,
				},
			);
		}
		this.busy.add(id);
		try {
			// A folder neo cannot remove now (the NAS is away) keeps the record: the call fails, the upload stays, and the stale
			// sweep tries again, so the folder is never left behind as one the panel no longer knows.
			await this.dropLeftover(row);
			this.jobs.delete(id);
			this.untrack(id);
			this.deps.db.delete(dropUpload).where(eq(dropUpload.id, id)).run();
		} finally {
			this.busy.delete(id);
		}
		await this.deps.storage.removeStaging(row.stagingDir).catch(() => {});
	}

	/**
	 * Removes every upload session created before `cutoff` (and its staging folder), whether it was committed or not; an open one
	 * takes the recorded folder of a commit that did not finish with it.
	 */
	async removeOlderThan(cutoff: number): Promise<number> {
		const stale = this.deps.db
			.select()
			.from(dropUpload)
			.where(lt(dropUpload.createdAt, cutoff))
			.all()
			.filter((row) => !this.busy.has(row.id));
		// Marked busy before the first `await`: a late commit of one of these cannot start while its staging goes.
		for (const row of stale) this.busy.add(row.id);
		for (const [id, job] of this.jobs) {
			if (job.state !== "committing" && job.at < cutoff) this.jobs.delete(id);
		}
		let removed = 0;
		for (const row of stale) {
			try {
				// A recorded folder that cannot be removed now keeps its row (and the staging): the next run tries again.
				await this.dropLeftover(row);
				await this.deps.storage.removeStaging(row.stagingDir).catch(() => {});
				this.deps.db.delete(dropUpload).where(eq(dropUpload.id, row.id)).run();
				if (row.committedAt === null) removed++;
			} catch (error) {
				this.deps.log?.(
					"drop: the folder of an unfinished commit could not be removed, its record is kept",
					{ itemId: row.itemId, name: errorName(error) },
				);
			} finally {
				this.busy.delete(row.id);
			}
		}
		return removed;
	}

	/**
	 * Removes the recorded folder of an open upload's commit that did not finish, before its row (the record) goes. It throws
	 * when the folder cannot be removed (the NAS does not answer): the caller then keeps the row, so the folder stays known and a
	 * later run removes it. Dropping the row first would turn the folder into an unknown one that nothing removes any more.
	 */
	private async dropLeftover(row: UploadRow): Promise<void> {
		if (row.committedAt !== null || row.itemId === null) return;
		await this.deps.storage.removeItemFolder(row.itemId);
	}

	/** Cuts the files of an upload back to its verified `received` bytes: what a chunk that failed left in them goes. */
	private async cutBack(row: UploadRow, window: Slot[]): Promise<void> {
		await this.deps.storage.stagedTrim(
			row.stagingDir,
			window
				.filter((slot) => slot.size > 0)
				.map((slot) => ({
					path: slot.path,
					size: Math.max(0, Math.min(slot.size, row.received - slot.start)),
				})),
		);
	}

	/**
	 * The end of an `ingest` whose commit failed: the folder it recorded is removed, then its row and staging. When the folder
	 * cannot be removed, the row stays (and so does the staging), and the stale sweep tries again.
	 */
	private async discardIngest(id: string, stagingDir: string): Promise<void> {
		const row = this.deps.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		if (row) {
			this.busy.add(id);
			try {
				await this.dropLeftover(row);
				this.deps.db.delete(dropUpload).where(eq(dropUpload.id, id)).run();
			} catch (error) {
				this.deps.log?.(
					"drop: the folder of a failed inbox commit could not be removed, its record is kept",
					{ itemId: row.itemId, name: errorName(error) },
				);
				return;
			} finally {
				this.busy.delete(id);
			}
		}
		await this.deps.storage.removeStaging(stagingDir).catch(() => {});
	}

	/**
	 * The check and the insert of an upload's reservation: the open uploads of the owner, the room in the quota, the row. No
	 * `await` anywhere in it (better-sqlite3 is synchronous), so two calls can never both see the room that one of them takes.
	 */
	/** Throws while nothing new is taken. */
	private takesNew(): void {
		const why = this.deps.held?.();
		if (why) throw new DropError("busy", why);
	}

	private reserve(
		owner: string,
		who: Who,
		bytes: number,
		row: {
			id: string;
			kind: UploadRow["kind"];
			name: string;
			declaredSize: number;
			relPaths: { path: string; size: number }[];
			stagingDir: string;
		},
		admit?: () => void,
	): void {
		const open_ = this.deps.db
			.select({ n: sql<number>`count(*)` })
			.from(dropUpload)
			.where(and(eq(dropUpload.owner, owner), isNull(dropUpload.committedAt)))
			.get();
		if ((open_?.n ?? 0) >= MAX_OPEN_PER_OWNER) {
			throw new DropError("quota", "Too many uploads are open at once");
		}
		this.deps.storage.assertRoom(bytes, who);
		admit?.();
		this.deps.db
			.insert(dropUpload)
			.values({ ...row, owner, received: 0, createdAt: this.deps.clock() })
			.run();
	}

	/** The row of an upload that is open and belongs to `owner`; anything else is "not found", whoever asks. */
	private open(id: string, owner: string): UploadRow {
		const row = this.deps.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		if (!row || row.owner !== owner || row.committedAt !== null) {
			throw new DropError("not-found", "No such upload");
		}
		return row;
	}
}

/** The files of an upload (one file, or the folder's list) validated and in declared order. */
function slotsOf(input: UploadBeginInput): { path: string; size: number }[] {
	if (input.kind !== "folder") {
		return [{ path: normaliseName(input.name), size: input.size }];
	}
	const seen = new Set<string>();
	const dirs = new Set<string>();
	const files = new Set<string>();
	const out: { path: string; size: number }[] = [];
	let total = 0;
	for (const entry of input.relPaths ?? []) {
		const path = normaliseRelPath(entry.path);
		// A file system that ignores case would make one file of two; refuse the pair here.
		const folded = path.toLowerCase();
		if (seen.has(folded)) {
			throw new DropError("bad-input", "A folder holds the same path twice");
		}
		seen.add(folded);
		const parts = folded.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (files.has(dir)) {
				throw new DropError("bad-input", "A path is both a file and a folder");
			}
			dirs.add(dir);
		}
		if (dirs.has(folded)) {
			throw new DropError("bad-input", "A path is both a file and a folder");
		}
		files.add(folded);
		total += entry.size;
		out.push({ path, size: entry.size });
	}
	if (total !== input.size) {
		throw new DropError(
			"bad-input",
			"The size of the folder is not the sum of its files",
		);
	}
	return out;
}

function place(slots: { path: string; size: number }[]): Slot[] {
	let start = 0;
	return slots.map((slot) => {
		const placed = { ...slot, start };
		start += slot.size;
		return placed;
	});
}

/** The index of the first slot that holds a byte at or after `pos` (slots.length when none does). */
function firstSlotAt(slots: Slot[], pos: number): number {
	let lo = 0;
	let hi = slots.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		const slot = slots[mid] as Slot;
		if (slot.start + slot.size <= pos) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * The slots that a chunk starting at `pos` can reach: from the one that holds byte `pos` up to the last that starts before the
 * chunk's end at the longest (50 MiB on). An earlier chunk that failed wrote no further than that either.
 */
function windowOf(slots: Slot[], pos: number): Slot[] {
	const first = firstSlotAt(slots, pos);
	let last = first;
	while (
		last < slots.length &&
		(slots[last] as Slot).start < pos + CHUNK_MAX_BYTES
	) {
		last++;
	}
	return slots.slice(first, last);
}
