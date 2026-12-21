import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
	chmod,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
	candidateVerdict,
	NEO_UPDATE,
	NeoError,
	type NeoReleaseManifest,
	type NeoUpdateSummary,
	type NeoUploadBeginInput,
	type NeoUploadBeginResult,
	type NeoUploadStatus,
	type ReleaseArch,
} from "@neo/shared";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { neoUpdateUpload } from "../db/schema.js";
import { scanRelease } from "./release.js";
import { releaseCheckMessage, verifyRelease } from "./release-check.js";
import type { ReleaseKey } from "./signature.js";

const IDLE_MS = 24 * 3_600_000;
/** A release that waited for the owner's go this long is thrown away: it only takes room. */
const READY_MS = 7 * 24 * 3_600_000;
const KEEP_ROW_MS = 3_600_000;
const UPLOAD_ID = /^[a-f0-9]{32}$/;

/** The finished upload, where the root helper reads it (a fixed name; `neo.update.stage` takes no path). */
export const PENDING_FILE = "pending.tar.gz";
/** The signed manifest and its signature next to it (the helper reads these too, by fixed names). */
export const PENDING_MANIFEST = "pending.manifest.json";
export const PENDING_SIGNATURE = "pending.manifest.json.minisig2";

/** A failure of a chunk write that the HTTP route turns into a status code. */
export class UpdateUploadError extends Error {
	constructor(
		readonly status: 404 | 409 | 413 | 400,
		message: string,
		readonly receivedBytes?: number,
	) {
		super(message);
		this.name = "UpdateUploadError";
	}
}

export interface UpdateUploadOptions {
	db: Db;
	/** `/var/lib/neo/updates`: neo's, mode 0700. The finished file is `<dir>/pending.tar.gz`. */
	dir: string;
	clock: () => number;
	/** What this neo is: a release for another architecture, or the same version, is refused with the preview. */
	running: () => {
		version: string;
		migrations: number;
		arch: ReleaseArch | null;
	};
	/** Versions in /opt/neo/releases: installing one of them again would reuse the folder on disk, not the upload. */
	installed: () => Promise<string[]>;
	/** Free bytes of `dir`'s file system (statfs by default). */
	freeBytes?: (dir: string) => Promise<number>;
	/** The keys this host trusts (neod's early look; the helper checks again as root). */
	keys: () => Promise<ReleaseKey[]>;
	/** root's `highest.json`: the highest version ever installed here, or null. */
	highest: () => Promise<string | null>;
}

const defaultFree = async (dir: string): Promise<number> => {
	const s = await statfs(dir);
	return s.bavail * s.bsize;
};

/**
 * One chunked, resumable upload of a release tarball at a time (`PUT /upload/neo-update/<id>`, the wire protocol of the ISO
 * upload with its own limits). The bytes land in `<dir>/upload-<id>.part` (0600, random id); `received_bytes` moves only after
 * a whole chunk is on disk and synced. `finish` checks the SHA-256 the owner gave, reads every header of the archive and, when
 * the release is a complete one for this host and a different version, renames the file to `pending.tar.gz` and keeps the
 * preview. A rejected file is deleted: nothing a failed check leaves can be applied.
 */
export class UpdateUploadStore {
	private readonly db: Db;
	private readonly dir: string;
	private readonly clock: () => number;
	private readonly running: UpdateUploadOptions["running"];
	private readonly installed: UpdateUploadOptions["installed"];
	private readonly freeBytes: (dir: string) => Promise<number>;
	private readonly keys: UpdateUploadOptions["keys"];
	private readonly highest: UpdateUploadOptions["highest"];
	private readonly locks = new Map<string, Promise<unknown>>();
	private beginning = false;

	constructor(opts: UpdateUploadOptions) {
		this.db = opts.db;
		this.dir = opts.dir;
		this.clock = opts.clock;
		this.running = opts.running;
		this.installed = opts.installed;
		this.freeBytes = opts.freeBytes ?? defaultFree;
		this.keys = opts.keys;
		this.highest = opts.highest;
	}

	get pendingManifestPath(): string {
		return join(this.dir, PENDING_MANIFEST);
	}

	get pendingSignaturePath(): string {
		return join(this.dir, PENDING_SIGNATURE);
	}

	/** Where the bytes of a download of the feed are written until they are checked (`upload-<id>.part`). */
	partFile(id: string): string {
		return this.part(id);
	}

	get pendingPath(): string {
		return join(this.dir, PENDING_FILE);
	}

	private part(id: string): string {
		if (!UPLOAD_ID.test(id)) throw new NeoError("NOT_FOUND", "No such upload");
		return join(this.dir, `upload-${id}.part`);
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
		return this.db
			.select()
			.from(neoUpdateUpload)
			.where(eq(neoUpdateUpload.id, id))
			.get();
	}

	private live() {
		return this.db
			.select()
			.from(neoUpdateUpload)
			.where(inArray(neoUpdateUpload.state, ["open", "ready"]))
			.get();
	}

	private openRow(id: string) {
		this.part(id);
		const row = this.row(id);
		if (!row || row.state !== "open")
			throw new UpdateUploadError(404, "No such upload");
		return row;
	}

	async begin(
		input: NeoUploadBeginInput,
		source: "upload" | "feed" = "upload",
	): Promise<NeoUploadBeginResult> {
		if (this.beginning || this.live()) {
			const row = this.live();
			throw new NeoError(
				"CONFLICT",
				row?.state === "ready"
					? "A release is already uploaded and waits for you: apply it or discard it first"
					: "An upload is already in progress: continue it or discard it first",
			);
		}
		this.beginning = true;
		try {
			await mkdir(this.dir, { recursive: true, mode: 0o700 });
			// The file, then the copy the helper makes under /var/lib/neo-update, then its unpacked tree.
			const need = 3 * input.sizeBytes + 1_073_741_824;
			const free = await this.freeBytes(this.dir);
			if (free < need)
				throw new NeoError(
					"CONFLICT",
					`Not enough free disk space: about ${Math.ceil(need / 1_048_576)} MiB are needed, ${Math.floor(free / 1_048_576)} MiB are free`,
				);
			const id = randomBytes(16).toString("hex");
			const handle = await open(this.part(id), "wx", 0o600);
			await handle.close();
			const now = this.clock();
			this.db
				.insert(neoUpdateUpload)
				.values({
					id,
					fileName: input.fileName,
					sizeBytes: input.sizeBytes,
					receivedBytes: 0,
					state: "open",
					source,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			return { uploadId: id, chunkBytes: NEO_UPDATE.CHUNK_BYTES };
		} finally {
			this.beginning = false;
		}
	}

	/** Appends one chunk at `offset`; returns the new received count. */
	write(
		uploadId: string,
		offset: number,
		body: NodeJS.ReadableStream,
		length: number,
	): Promise<number> {
		return this.serial(uploadId, async () => {
			const row = this.openRow(uploadId);
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new UpdateUploadError(400, "Invalid offset");
			if (offset !== row.receivedBytes)
				throw new UpdateUploadError(409, "Wrong offset", row.receivedBytes);
			if (
				!Number.isSafeInteger(length) ||
				length < 0 ||
				length > NEO_UPDATE.CHUNK_BYTES ||
				offset + length > row.sizeBytes
			)
				throw new UpdateUploadError(
					413,
					"The chunk is too big",
					row.receivedBytes,
				);
			const path = this.part(uploadId);
			let seen = 0;
			const counter = async function* (source: NodeJS.ReadableStream) {
				for await (const chunk of source) {
					const buffer = chunk as Buffer;
					seen += buffer.length;
					if (seen > length)
						throw new UpdateUploadError(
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
				if (error instanceof UpdateUploadError) throw error;
				throw new UpdateUploadError(
					400,
					"The chunk did not arrive",
					row.receivedBytes,
				);
			}
			if (seen !== length)
				throw new UpdateUploadError(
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
				.update(neoUpdateUpload)
				.set({ receivedBytes: received, updatedAt: this.clock() })
				.where(eq(neoUpdateUpload.id, uploadId))
				.run();
			return received;
		});
	}

	status(uploadId: string): NeoUploadStatus {
		this.part(uploadId);
		const row = this.row(uploadId);
		if (!row || row.state !== "open")
			throw new NeoError("NOT_FOUND", "No such upload");
		return { receivedBytes: row.receivedBytes, sizeBytes: row.sizeBytes };
	}

	/** The upload in progress, or null. */
	inProgress(): {
		uploadId: string;
		fileName: string;
		receivedBytes: number;
		sizeBytes: number;
	} | null {
		const row = this.live();
		if (!row || row.state !== "open") return null;
		return {
			uploadId: row.id,
			fileName: row.fileName,
			receivedBytes: row.receivedBytes,
			sizeBytes: row.sizeBytes,
		};
	}

	/** The finished, checked upload that waits for the owner's go, or null. */
	pending(): { uploadId: string; summary: NeoUpdateSummary } | null {
		const row = this.live();
		if (!row || row.state !== "ready" || !row.summary) return null;
		return {
			uploadId: row.id,
			summary: JSON.parse(row.summary) as NeoUpdateSummary,
		};
	}

	/**
	 * Checks the finished upload and, if it is a release this host can take, makes it the pending one. Every refusal deletes
	 * the file and says why.
	 */
	finish(
		uploadId: string,
		manifestText: string,
		signatureText: string,
	): Promise<NeoUpdateSummary> {
		return this.serial(uploadId, async () => {
			const row = this.openRow(uploadId);
			if (row.receivedBytes !== row.sizeBytes)
				throw new NeoError(
					"CONFLICT",
					`The upload is not complete (${row.receivedBytes} of ${row.sizeBytes} bytes)`,
				);
			const path = this.part(uploadId);
			const onDisk = await stat(path).catch(() => null);
			if (!onDisk || onDisk.size !== row.sizeBytes) {
				await this.drop(uploadId);
				throw new NeoError(
					"CONFLICT",
					"The uploaded file is missing or the wrong size; upload it again",
				);
			}
			let summary: NeoUpdateSummary;
			try {
				summary = await this.check(
					path,
					row,
					manifestText,
					signatureText,
					"upload",
				);
			} catch (error) {
				await this.drop(uploadId);
				throw error;
			}
			await this.makePending(
				uploadId,
				path,
				manifestText,
				signatureText,
				summary,
			);
			return summary;
		});
	}

	/**
	 * The early look at a finished tarball with its manifest and signature (the helper repeats it all as root): the signature with
	 * the keys this host trusts (any channel, `local` included), the arch, the file's size and SHA-256 against the manifest, the
	 * version and migration rules, and the archive's own headers.
	 */
	private async check(
		path: string,
		row: { fileName: string; sizeBytes: number },
		manifestText: string,
		signatureText: string,
		source: "upload" | "feed",
	): Promise<NeoUpdateSummary> {
		const keys = await this.keys();
		if (keys.length === 0)
			throw new NeoError("UNAVAILABLE", "This host has no release key");
		let manifest: NeoReleaseManifest;
		let keyId: string;
		try {
			const verified = verifyRelease(
				Buffer.from(manifestText, "utf8"),
				signatureText,
				keys,
			);
			manifest = verified.manifest;
			keyId = verified.key.id;
		} catch (error) {
			const message = releaseCheckMessage(error);
			if (message !== null) throw new NeoError("INVALID", message);
			throw error;
		}
		const running = this.running();
		if (running.arch !== null && manifest.arch !== running.arch)
			throw new NeoError(
				"INVALID",
				`This release is built for ${manifest.arch}, this host is ${running.arch}`,
			);
		if (row.fileName !== manifest.file || row.sizeBytes !== manifest.size)
			throw new NeoError(
				"INVALID",
				"The file is not the one its manifest describes",
			);
		const hash = createHash("sha256");
		await pipeline(createReadStream(path), hash);
		const actual = hash.digest("hex");
		if (actual !== manifest.sha256)
			throw new NeoError(
				"INVALID",
				"The file does not match its manifest; it was discarded",
			);
		if (manifest.version === running.version)
			throw new NeoError(
				"CONFLICT",
				`${manifest.version} is the release that is running now`,
			);
		let verdict: ReturnType<typeof candidateVerdict>;
		try {
			verdict = candidateVerdict({
				running: running.version,
				runningMigrations: running.migrations,
				highest: await this.highest(),
				candidate: manifest.version,
				minFrom: manifest.minFrom,
				migrations: manifest.migrations,
			});
		} catch {
			throw new NeoError(
				"INVALID",
				"The release that is running has no version this check can compare",
			);
		}
		if (verdict === "lower")
			throw new NeoError(
				"CONFLICT",
				"This build is not newer than the release that is running",
			);
		if (verdict === "below-highest")
			throw new NeoError(
				"CONFLICT",
				"This build is older than one that was installed on this host before",
			);
		if (verdict === "min-from")
			throw new NeoError(
				"CONFLICT",
				`This build can only be installed over ${manifest.minFrom} or newer: update to that first`,
			);
		if (verdict === "migrations")
			throw new NeoError(
				"CONFLICT",
				"This build has fewer database migrations than the running one",
			);
		const scan = await scanRelease(createReadStream(path));
		if (
			scan.version !== manifest.version ||
			scan.arch !== manifest.arch ||
			scan.migrations !== manifest.migrations
		)
			throw new NeoError(
				"INVALID",
				"What is inside the file is not what its manifest says",
			);
		if ((await this.installed()).includes(scan.version))
			throw new NeoError(
				"CONFLICT",
				`${scan.version} is already installed on this host: use "Roll back" to return to it`,
			);
		return {
			...scan,
			fileName: row.fileName,
			sizeBytes: row.sizeBytes,
			sha256: actual,
			runningVersion: running.version,
			runningMigrations: running.migrations,
			channel: manifest.channel,
			keyId,
			security: manifest.security,
			published: manifest.published,
			notes: manifest.notes,
			source,
		};
	}

	/** The three files of the helper's fixed names (0600), and the row that says a build waits for the owner's go. */
	private async makePending(
		uploadId: string,
		path: string,
		manifestText: string,
		signatureText: string,
		summary: NeoUpdateSummary,
	): Promise<void> {
		await rm(this.pendingPath, { force: true });
		await rename(path, this.pendingPath);
		await chmod(this.pendingPath, 0o600);
		for (const [file, text] of [
			[this.pendingManifestPath, manifestText],
			[this.pendingSignaturePath, signatureText],
		] as const) {
			await rm(file, { force: true });
			const handle = await open(file, "wx", 0o600);
			try {
				await handle.writeFile(text, "utf8");
			} finally {
				await handle.close();
			}
		}
		this.db
			.update(neoUpdateUpload)
			.set({
				state: "ready",
				sha256: summary.sha256,
				summary: JSON.stringify(summary),
				manifest: manifestText,
				signature: signatureText,
				updatedAt: this.clock(),
			})
			.where(eq(neoUpdateUpload.id, uploadId))
			.run();
	}

	/**
	 * A download of the feed whose bytes lie in `partFile(id)`: the same early look, then it waits as the pending build (the
	 * download is kept for "Try again"). A refusal deletes the file and the row.
	 */
	finishFeed(
		uploadId: string,
		manifestText: string,
		signatureText: string,
	): Promise<NeoUpdateSummary> {
		return this.serial(uploadId, async () => {
			const row = this.openRow(uploadId);
			const path = this.part(uploadId);
			let summary: NeoUpdateSummary;
			try {
				summary = await this.check(
					path,
					row,
					manifestText,
					signatureText,
					"feed",
				);
			} catch (error) {
				await this.drop(uploadId);
				throw error;
			}
			await this.makePending(
				uploadId,
				path,
				manifestText,
				signatureText,
				summary,
			);
			return summary;
		});
	}

	/** The row of a feed download in progress, to give it the bytes it has: only the service writes to its part file. */
	markReceived(uploadId: string, bytes: number): void {
		this.db
			.update(neoUpdateUpload)
			.set({ receivedBytes: bytes, updatedAt: this.clock() })
			.where(eq(neoUpdateUpload.id, uploadId))
			.run();
	}

	/** The source of the build that waits (an upload or a download of the feed). */
	pendingSource(): "upload" | "feed" | null {
		const row = this.live();
		return row?.state === "ready" ? row.source : null;
	}

	/** Ends a feed download that did not finish: its file and row go. */
	abandon(uploadId: string): Promise<void> {
		return this.serial(uploadId, () => this.drop(uploadId));
	}

	/** Throws the upload away, whatever state it is in (a pending release too). */
	discard(): Promise<void> {
		const row = this.live();
		if (!row) return Promise.resolve();
		return this.serial(row.id, () => this.drop(row.id));
	}

	/** After the release was handed to the helper: the file and the row are no longer needed. */
	consume(uploadId: string): Promise<void> {
		return this.serial(uploadId, () => this.drop(uploadId));
	}

	private async drop(uploadId: string): Promise<void> {
		const row = this.row(uploadId);
		await rm(this.part(uploadId), { force: true });
		if (row?.state === "ready") {
			await rm(this.pendingPath, { force: true });
			await rm(this.pendingManifestPath, { force: true });
			await rm(this.pendingSignaturePath, { force: true });
		}
		this.db
			.update(neoUpdateUpload)
			.set({ state: "aborted", updatedAt: this.clock() })
			.where(eq(neoUpdateUpload.id, uploadId))
			.run();
	}

	/** Removes uploads idle for 24 h, a release that waited a week, finished rows after an hour, and files nobody owns. */
	async sweep(): Promise<void> {
		const now = this.clock();
		for (const row of this.db
			.select()
			.from(neoUpdateUpload)
			.where(
				and(
					eq(neoUpdateUpload.state, "open"),
					lt(neoUpdateUpload.updatedAt, now - IDLE_MS),
				),
			)
			.all())
			await this.discardId(row.id);
		for (const row of this.db
			.select()
			.from(neoUpdateUpload)
			.where(
				and(
					eq(neoUpdateUpload.state, "ready"),
					lt(neoUpdateUpload.updatedAt, now - READY_MS),
				),
			)
			.all())
			await this.discardId(row.id);
		this.db
			.delete(neoUpdateUpload)
			.where(
				and(
					eq(neoUpdateUpload.state, "aborted"),
					lt(neoUpdateUpload.updatedAt, now - KEEP_ROW_MS),
				),
			)
			.run();
		// A rollback that puts an older database back brings rows of uploads that this host has since used or lost: a row
		// whose file is gone would block the slot ("a release waits for you") with nothing to apply.
		const orphan = this.live();
		if (orphan) {
			const file =
				orphan.state === "ready" ? this.pendingPath : this.part(orphan.id);
			if (!(await stat(file).catch(() => null)))
				await this.discardId(orphan.id);
		}
		const live = this.live();
		for (const entry of await readdir(this.dir).catch(() => [] as string[])) {
			const match = /^upload-([a-f0-9]{32})\.part$/.exec(entry);
			if (match && !(live?.state === "open" && live.id === match[1]))
				await rm(join(this.dir, entry), { force: true });
			if (
				(entry === PENDING_FILE ||
					entry === PENDING_MANIFEST ||
					entry === PENDING_SIGNATURE) &&
				live?.state !== "ready"
			)
				await rm(join(this.dir, entry), { force: true });
		}
	}

	private discardId(id: string): Promise<void> {
		return this.serial(id, () => this.drop(id));
	}
}
