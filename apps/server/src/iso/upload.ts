import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { type VmDriver, vmOn } from "@neo/host";
import {
	type BoxId,
	ISO_UPLOAD,
	IsoName,
	type IsoUploadBeginInput,
	type IsoUploadBeginResult,
	type IsoUploadStatus,
	NeoError,
} from "@neo/shared";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { isoUpload, isoUploadBox } from "../db/schema.js";
import { boxNeed, type DiskGuard, type Release } from "../machines/guard.js";

const IDLE_MS = 24 * 3_600_000;
/** A finished or aborted upload row is kept this long, so a late status call still gets an answer. */
const KEEP_ROW_MS = 3_600_000;
const UPLOAD_ID = /^[a-f0-9]{32}$/;

/** A failure of a chunk write that the HTTP route turns into a status code. */
export class UploadError extends Error {
	constructor(
		readonly status: 404 | 409 | 413 | 400,
		message: string,
		readonly receivedBytes?: number,
	) {
		super(message);
		this.name = "UploadError";
	}
}

const DOWNLOAD_LEFTOVER_MS = 24 * 3_600_000;

export interface UploadStoreOptions {
	db: Db;
	/** `/var/lib/neo/uploads`: the staging files, mode 0700. */
	dir: string;
	clock: () => number;
	guard: DiskGuard;
	/** Used to refuse a name that is already in the image library. */
	driver: VmDriver;
}

/**
 * Chunked, resumable ISO uploads. The bytes land in `<dir>/<uploadId>.part` (mode 0600, the id is random and never
 * derived from the name); `received_bytes` moves only after a whole chunk is on disk and synced, so an interrupted
 * chunk is simply sent again from the last complete one. `finish` hands the staging file to the `iso.upload` job.
 */
export class UploadStore {
	private readonly db: Db;
	private readonly dir: string;
	private readonly clock: () => number;
	private readonly guard: DiskGuard;
	private readonly driver: VmDriver;
	/** One writer per upload: chunks, finish and abort of one upload never overlap. */
	private readonly locks = new Map<string, Promise<unknown>>();
	/** Names being claimed by a `begin` that has not written its row yet: two tabs cannot both pass the check. */
	private readonly claiming = new Set<string>();
	/** The disk room each open upload has promised (staging file and library copy), until its staging file is gone. */
	private readonly space = new Map<string, Release>();

	constructor(opts: UploadStoreOptions) {
		this.db = opts.db;
		this.dir = opts.dir;
		this.clock = opts.clock;
		this.guard = opts.guard;
		this.driver = opts.driver;
	}

	/** Where staged files live: uploads here, downloads of the URL job too (`dl-<jobId>.part`). */
	get stagingDir(): string {
		return this.dir;
	}

	private file(id: string): string {
		if (!UPLOAD_ID.test(id)) throw new NeoError("NOT_FOUND", "No such upload");
		return join(this.dir, `${id}.part`);
	}

	private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.locks.get(id) ?? Promise.resolve();
		const next = previous.then(fn, fn);
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		this.locks.set(id, tail);
		void tail.then(() => {
			if (this.locks.get(id) === tail) this.locks.delete(id);
		});
		return next;
	}

	private row(id: string) {
		return this.db.select().from(isoUpload).where(eq(isoUpload.id, id)).get();
	}

	/** The box whose library an upload goes into: this server unless a row says otherwise. */
	private boxOf(id: string): BoxId {
		const row = this.db
			.select()
			.from(isoUploadBox)
			.where(eq(isoUploadBox.uploadId, id))
			.get();
		return row ? (row.box as BoxId) : "local";
	}

	private openRow(id: string) {
		this.file(id);
		const row = this.row(id);
		if (!row || row.state !== "open")
			throw new UploadError(404, "No such upload");
		return row;
	}

	private async nameTaken(name: string, box: BoxId): Promise<boolean> {
		const open = this.db
			.select()
			.from(isoUpload)
			.where(
				and(
					eq(isoUpload.name, name),
					inArray(isoUpload.state, ["open", "finishing"]),
				),
			)
			.get();
		if (open) return true;
		return (await vmOn(this.driver, box).volumes("neo-iso")).some(
			(v) => v.name === name,
		);
	}

	async begin(input: IsoUploadBeginInput): Promise<IsoUploadBeginResult> {
		const name = input.name;
		if (!IsoName.safeParse(name).success)
			throw new NeoError("INVALID", "Invalid image name");
		if (
			!Number.isSafeInteger(input.sizeBytes) ||
			input.sizeBytes < 1 ||
			input.sizeBytes > ISO_UPLOAD.MAX_BYTES
		)
			throw new NeoError("INVALID", "Invalid image size");
		if (this.claiming.has(name))
			throw new NeoError("CONFLICT", `An image named ${name} already exists`);
		this.claiming.add(name);
		try {
			return await this.beginClaimed(input);
		} finally {
			this.claiming.delete(name);
		}
	}

	private async beginClaimed(
		input: IsoUploadBeginInput,
	): Promise<IsoUploadBeginResult> {
		const name = input.name;
		const box = input.box ?? "local";
		if (await this.nameTaken(name, box))
			throw new NeoError("CONFLICT", `An image named ${name} already exists`);
		// The staging file plus the copy in the pool.
		const unspace = await this.guard.check({
			bytes: 2 * input.sizeBytes,
			purpose: "upload",
			...boxNeed(box),
		});

		const id = randomBytes(16).toString("hex");
		try {
			await mkdir(this.dir, { recursive: true, mode: 0o700 });
			const handle = await open(this.file(id), "wx", 0o600);
			await handle.close();
			const now = this.clock();
			this.db
				.insert(isoUpload)
				.values({
					id,
					name,
					sizeBytes: input.sizeBytes,
					receivedBytes: 0,
					createdAt: now,
					updatedAt: now,
					state: "open",
				})
				.run();
			if (box !== "local")
				this.db.insert(isoUploadBox).values({ uploadId: id, box }).run();
		} catch (error) {
			unspace();
			throw error;
		}
		this.space.set(id, unspace);
		return { uploadId: id, chunkBytes: ISO_UPLOAD.CHUNK_BYTES };
	}

	/**
	 * Appends one chunk at `offset`. Returns the new received count. `length` is the declared Content-Length.
	 * Throws UploadError: 404 unknown upload, 409 offset is not the current length, 413 too big.
	 */
	write(
		uploadId: string,
		offset: number,
		body: NodeJS.ReadableStream,
		length: number,
	): Promise<number> {
		return this.serial(uploadId, async () => {
			const row = this.openRow(uploadId);
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new UploadError(400, "Invalid offset");
			if (offset !== row.receivedBytes)
				throw new UploadError(409, "Wrong offset", row.receivedBytes);
			if (
				!Number.isSafeInteger(length) ||
				length < 0 ||
				length > ISO_UPLOAD.CHUNK_BYTES ||
				offset + length > row.sizeBytes
			)
				throw new UploadError(413, "The chunk is too big", row.receivedBytes);

			const path = this.file(uploadId);
			let seen = 0;
			const counter = async function* (source: NodeJS.ReadableStream) {
				for await (const chunk of source) {
					const buffer = chunk as Buffer;
					seen += buffer.length;
					if (seen > length)
						throw new UploadError(
							413,
							"The chunk is longer than declared",
							row.receivedBytes,
						);
					yield buffer;
				}
			};
			try {
				await pipeline(
					counter(body),
					createWriteStream(path, { flags: "r+", start: offset }),
				);
			} catch (error) {
				if (error instanceof UploadError) throw error;
				// The connection broke mid-chunk: received_bytes stays at the last complete chunk.
				throw new UploadError(
					400,
					"The chunk did not arrive",
					row.receivedBytes,
				);
			}
			if (seen !== length)
				throw new UploadError(
					400,
					"The chunk is shorter than declared",
					row.receivedBytes,
				);
			const handle = await open(path, "r+");
			try {
				await handle.sync();
			} finally {
				await handle.close();
			}
			const received = offset + length;
			this.db
				.update(isoUpload)
				.set({ receivedBytes: received, updatedAt: this.clock() })
				.where(eq(isoUpload.id, uploadId))
				.run();
			// The bytes now in the staging file are missing from the free space: they no longer count as promised room.
			this.space.get(uploadId)?.progress?.(received);
			return received;
		});
	}

	status(uploadId: string): IsoUploadStatus {
		this.file(uploadId);
		const row = this.row(uploadId);
		if (!row || (row.state !== "open" && row.state !== "finishing"))
			throw new NeoError("NOT_FOUND", "No such upload");
		return { receivedBytes: row.receivedBytes, sizeBytes: row.sizeBytes };
	}

	/** Checks the upload is complete (and the checksum, when given), then marks it for the job. */
	finish(
		uploadId: string,
		sha256?: string,
	): Promise<{ file: string; name: string; sizeBytes: number; box?: BoxId }> {
		return this.serial(uploadId, async () => {
			this.file(uploadId);
			const row = this.row(uploadId);
			if (!row || row.state !== "open")
				throw new NeoError("NOT_FOUND", "No such upload");
			if (row.receivedBytes !== row.sizeBytes)
				throw new NeoError(
					"CONFLICT",
					`The upload is not complete (${row.receivedBytes} of ${row.sizeBytes} bytes)`,
				);
			const path = this.file(uploadId);
			const onDisk = await stat(path).catch(() => null);
			if (!onDisk || onDisk.size !== row.sizeBytes) {
				await this.drop(uploadId, "aborted");
				throw new NeoError(
					"CONFLICT",
					"The staged file is missing or the wrong size; upload it again",
				);
			}
			if (sha256 !== undefined) {
				const hash = createHash("sha256");
				await pipeline(createReadStream(path), hash);
				if (hash.digest("hex") !== sha256.toLowerCase()) {
					await this.drop(uploadId, "aborted");
					throw new NeoError(
						"INVALID",
						"The checksum does not match; the upload was discarded",
					);
				}
			}
			const box = this.boxOf(row.id);
			// The name may have been taken since `begin`.
			const clash = (await vmOn(this.driver, box).volumes("neo-iso")).some(
				(v) => v.name === row.name,
			);
			if (clash) {
				await this.drop(uploadId, "aborted");
				throw new NeoError(
					"CONFLICT",
					`An image named ${row.name} already exists`,
				);
			}
			this.db
				.update(isoUpload)
				.set({ state: "finishing", updatedAt: this.clock() })
				.where(eq(isoUpload.id, uploadId))
				.run();
			return {
				file: path,
				name: row.name,
				sizeBytes: row.sizeBytes,
				...(box === "local" ? {} : { box }),
			};
		});
	}

	/**
	 * The disk room an open upload has promised (staging file and library copy), as the guard hands it out. The
	 * `iso.upload` job reports through it how much of the library copy it has written.
	 */
	room(uploadId: string): Release | undefined {
		return this.space.get(uploadId);
	}

	/**
	 * On start: the uploads that were open or being copied when neo ended promise their room again, less the bytes
	 * already written. Without it the reservations of all of them are lost with the process, and a second upload would be
	 * told the room is free that these are still filling. A guard that cannot restore leaves the upload unguarded.
	 */
	async restoreSpace(): Promise<void> {
		if (!this.guard.restore) return;
		const rows = this.db
			.select()
			.from(isoUpload)
			.where(inArray(isoUpload.state, ["open", "finishing"]))
			.all();
		for (const row of rows) {
			if (this.space.has(row.id)) continue;
			try {
				this.space.set(
					row.id,
					await this.guard.restore({
						bytes: 2 * row.sizeBytes,
						purpose: "upload",
						...boxNeed(this.boxOf(row.id)),
						// The staging file is complete once the upload is finishing.
						writtenBytes:
							row.state === "finishing" ? row.sizeBytes : row.receivedBytes,
					}),
				);
			} catch {
				// the pool is not available right now: this upload runs unguarded until it ends
			}
		}
	}

	/** Gives the upload's promised disk room back: the staging file is gone or the library copy is done. */
	releaseSpace(uploadId: string): void {
		this.space.get(uploadId)?.();
		this.space.delete(uploadId);
	}

	/** Takes an upload back from "finishing" (the job could not be started). */
	reopen(uploadId: string): Promise<void> {
		return this.serial(uploadId, async () => {
			this.file(uploadId);
			this.db
				.update(isoUpload)
				.set({ state: "open", updatedAt: this.clock() })
				.where(
					and(eq(isoUpload.id, uploadId), eq(isoUpload.state, "finishing")),
				)
				.run();
		});
	}

	abort(uploadId: string): Promise<void> {
		return this.serial(uploadId, async () => {
			this.file(uploadId);
			const row = this.row(uploadId);
			if (!row || row.state === "aborted") return;
			if (row.state === "finishing")
				throw new NeoError(
					"CONFLICT",
					"The upload is being copied into the library",
				);
			await this.drop(uploadId, "aborted");
		});
	}

	private async drop(
		uploadId: string,
		state: "aborted" | "done",
	): Promise<void> {
		await rm(this.file(uploadId), { force: true });
		this.releaseSpace(uploadId);
		this.db
			.update(isoUpload)
			.set({ state, updatedAt: this.clock() })
			.where(eq(isoUpload.id, uploadId))
			.run();
	}

	/**
	 * Removes uploads idle for 24 h, finished rows after an hour, and staging files nobody owns. `inUse` lists the uploads
	 * an `iso.upload` job is working on: a `finishing` upload that no job has had for a day (neo ended between `finish` and
	 * starting the job) is aborted, which frees its name, its disk room and its staging file.
	 */
	async sweep(inUse: ReadonlySet<string>): Promise<void> {
		const now = this.clock();
		const idle = this.db
			.select()
			.from(isoUpload)
			.where(
				and(
					eq(isoUpload.state, "open"),
					lt(isoUpload.updatedAt, now - IDLE_MS),
				),
			)
			.all();
		for (const row of idle) await this.abort(row.id).catch(() => {});

		// A finishing upload whose staging file is gone has been copied (or failed): the job deleted the file.
		for (const row of this.db
			.select()
			.from(isoUpload)
			.where(eq(isoUpload.state, "finishing"))
			.all()) {
			const exists = await stat(this.file(row.id)).catch(() => null);
			if (!exists) {
				this.releaseSpace(row.id);
				this.db
					.update(isoUpload)
					.set({ state: "done", updatedAt: now })
					.where(eq(isoUpload.id, row.id))
					.run();
			} else if (row.updatedAt < now - IDLE_MS && !inUse.has(row.id)) {
				await this.drop(row.id, "aborted");
			}
		}
		this.db
			.delete(isoUpload)
			.where(
				and(
					inArray(isoUpload.state, ["done", "aborted"]),
					lt(isoUpload.updatedAt, now - KEEP_ROW_MS),
				),
			)
			.run();

		const known = new Set(
			this.db
				.select({ id: isoUpload.id })
				.from(isoUpload)
				.all()
				.map((r) => r.id),
		);
		for (const entry of await readdir(this.dir).catch(() => [] as string[])) {
			const m = /^([a-f0-9]{32})\.part$/.exec(entry);
			if (m?.[1] && !known.has(m[1]))
				await rm(join(this.dir, entry), { force: true });
			// A download job that was killed leaves its file behind; no download takes a day.
			if (/^dl-[a-z0-9]{12}(\.[a-z]+)?\.part$/.test(entry)) {
				const old = await stat(join(this.dir, entry)).then(
					(st) => now - st.mtimeMs > DOWNLOAD_LEFTOVER_MS,
					() => false,
				);
				if (old) await rm(join(this.dir, entry), { force: true });
			}
		}
	}
}
