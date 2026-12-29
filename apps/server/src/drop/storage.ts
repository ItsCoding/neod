import { dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import type { DropSettings } from "@neo/shared";
import { isNull, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropItem, dropUpload } from "../db/schema.js";
import {
	writeZip,
	type ZipItem,
	ZipSizeError,
	zipLayout,
} from "../files/zip.js";
import type { StorageService } from "../storage/service.js";
import { DropError } from "./errors.js";
import type { FilesClient } from "./files/client.js";
import type { SlotSpec } from "./files/protocol.js";
import {
	DEFAULT_LOCAL_ROOT,
	DEFAULT_STATE_ROOT,
	type DropDisks,
	type DropRoot,
	type FilesPlacement,
	InProcessPlacement,
	type Placed,
	STATE_LOCK_CONF,
	TargetResolver,
} from "./files/target.js";
import { freeName, takenNames } from "./names.js";

export {
	DEFAULT_LOCAL_ROOT,
	DEFAULT_STATE_ROOT,
	type DropRoot,
	STATE_LOCK_CONF,
};

const ITEMS = "items";
/** The names neo gives item folders (`newDropId`, and any id of the same alphabet). */
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Free space on the staging disk that an upload leaves untouched. */
export const STAGING_MARGIN_BYTES = 2 * 1024 * 1024 * 1024;
/** The folder inside an upload's staging folder that holds its files. */
const FILES = "files";

export interface DropStorageDeps {
	db: Db;
	settings: () => DropSettings;
	storage: Pick<StorageService, "ensureMounted" | "pathOf">;
	/** The data disks; without them a target on one is UNAVAILABLE. */
	disks?: DropDisks;
	/** Default `/var/lib/neo/drop`. */
	localRoot?: string;
	/**
	 * The local folder uploads are staged in, for every target (a NAS is only written when an upload is committed, so nobody
	 * who can write to the share sees or touches a half-finished upload). Default: `<localRoot>-staging`.
	 */
	stagingRoot?: string;
	/** Free bytes of the disk `path` is on (default: the file process asks `statfs`); tests replace it. */
	freeBytes?: (path: string) => Promise<number>;
	/** The folder the state lock encrypts. Default `/var/lib/neo`; tests point it elsewhere. */
	stateRoot?: string;
	/** Default `/etc/neo/state-lock.conf`; tests point it elsewhere. */
	stateLockConf?: string;
	/** Where the file process is (see `files/target.ts`). Default: the same server in this process (dev and tests). */
	files?: FilesPlacement;
	clock: () => number;
	/** Where it is said what is wrong on a data disk with the Drop folder. */
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface ZipResult {
	stream: Readable;
	/** The exact length of the archive (nothing is compressed). */
	size: number;
	/** Symlinks and special files that were left out. */
	skipped: number;
}

const forbidden = (message: string) => new DropError("forbidden", message);

/** What goes into a zip: its entries, where each file's bytes are, and how many things were left out. */
interface ZipParts {
	items: ZipItem[];
	sources: Map<string, string>;
	skipped: number;
}

/** Adds what is in a folder below the root; with `topName` under a folder of that name. */
async function addFolder(
	client: FilesClient,
	parts: ZipParts,
	relDir: string,
	topName?: string,
): Promise<void> {
	const walked = await client.walk("root", relDir);
	const prefix = topName === undefined ? "" : `${topName}/`;
	parts.skipped += walked.skipped;
	if (topName !== undefined)
		parts.items.push({
			name: prefix,
			size: 0,
			mtimeMs: walked.mtimeMs,
			mode: 0o755,
		});
	for (const entry of walked.entries) {
		const dir = entry.type === "dir";
		const name = `${prefix}${entry.path}${dir ? "/" : ""}`;
		parts.items.push({
			name,
			size: dir ? 0 : entry.size,
			mtimeMs: entry.mtimeMs,
			mode: dir ? 0o755 : 0o644,
		});
		if (!dir) parts.sources.set(name, `${relDir}/${entry.path}`);
	}
}

function zipOf(client: FilesClient, parts: ZipParts): ZipResult {
	let layout: ReturnType<typeof zipLayout>;
	try {
		layout = zipLayout(parts.items);
	} catch (error) {
		if (error instanceof ZipSizeError) {
			throw new DropError(
				"bad-input",
				`This folder cannot be zipped: ${error.message}`,
			);
		}
		throw error;
	}
	const open = (item: ZipItem) =>
		readAll(client, parts.sources.get(item.name) as string);
	return {
		stream: Readable.from(writeZip(parts.items, open), { objectMode: false }),
		size: layout.total,
		skipped: parts.skipped,
	};
}

/**
 * The Drop folder: where it is (local or a NAS share), the quota and every file operation. The operations are not done here:
 * they are calls to the confined file process (`files/`), which sees only the Drop root and the staging folder, so a link that
 * somebody writes to the NAS share can never lead anywhere else. This class holds the rules (quota, paths neo accepts) and the
 * conversion between the staged paths the upload code uses and the relative paths the file process takes.
 */
export class DropStorage {
	private readonly placement: FilesPlacement;

	constructor(private readonly deps: DropStorageDeps) {
		this.placement =
			deps.files ??
			new InProcessPlacement(
				new TargetResolver({
					settings: deps.settings,
					storage: deps.storage,
					disks: deps.disks,
					log: deps.log,
					localRoot: deps.localRoot,
					stagingRoot: deps.stagingRoot,
					stateRoot: deps.stateRoot,
					stateLockConf: deps.stateLockConf,
				}),
			);
	}

	/** Stops the in-process file server (a no-op under systemd, where the unit is not neo's to stop). */
	close(): Promise<void> {
		return this.placement.close();
	}

	/** Lets go of a data disk that is away or is no longer Drop's. */
	letGo(): Promise<void> {
		return this.placement.letGo();
	}

	/** The file process, pointed at the current target. UNAVAILABLE while it starts. */
	async files(): Promise<Placed> {
		return this.placement.ensure();
	}

	/** The Drop root, created (0700) if missing. A NAS share that does not answer is UNAVAILABLE. */
	async root(): Promise<DropRoot> {
		return (await this.placement.ensure()).root;
	}

	/**
	 * What is used: every item that is not deleted, plus the declared size of every upload in progress (the room an upload
	 * asked for is promised to it from `begin`, so two uploads cannot both claim the last gigabytes).
	 */
	usage(): { usedBytes: number; quotaBytes: number } {
		const { db } = this.deps;
		const items = db
			.select({ n: sql<number>`coalesce(sum(${dropItem.size}), 0)` })
			.from(dropItem)
			.where(isNull(dropItem.deletedAt))
			.get();
		const uploads = db
			.select({ n: sql<number>`coalesce(sum(${dropUpload.declaredSize}), 0)` })
			.from(dropUpload)
			.where(isNull(dropUpload.committedAt))
			.get();
		return {
			usedBytes: (items?.n ?? 0) + (uploads?.n ?? 0),
			quotaBytes: this.deps.settings().quotaBytes,
		};
	}

	/**
	 * Refuses (QUOTA) a write of `bytes` that would not fit. Guests also leave 10 % of the quota free for the owner. Synchronous
	 * on purpose: the caller checks and inserts its reservation with no `await` between them, so parallel uploads cannot both
	 * pass the check before either has reserved its room.
	 */
	assertRoom(bytes: number, who: "owner" | "guest"): void {
		const { usedBytes, quotaBytes } = this.usage();
		const after = usedBytes + bytes;
		if (after > quotaBytes) {
			throw new DropError("quota", "There is not enough room left in Drop");
		}
		if (who === "guest" && quotaBytes - after < quotaBytes * 0.1) {
			throw new DropError("quota", "There is not enough room left in Drop");
		}
	}

	/** The staging folder of one upload (on the host: a path under the staging folder), made 0700. */
	async stagingDir(uploadId: string): Promise<string> {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(uploadId)) {
			throw new DropError("bad-input", "Bad upload id");
		}
		const { client, staging } = await this.files();
		await client.mkdir("staging", uploadId);
		return join(staging, uploadId);
	}

	/**
	 * Copies a staged file or folder to `relTarget` below the root (a place that does not exist yet; the folders above it are
	 * made). The staged copy is left where it is: the caller removes the staging folder once the item's row exists, so a commit
	 * that fails after the copy can be asked again. A copy that fails is removed again by the file process.
	 */
	async commitInto(stagingPath: string, relTarget: string): Promise<void> {
		const { client, staging } = await this.files();
		const from = stagedRel(staging, stagingPath);
		const parent = dirname(relTarget);
		if (parent !== ".") await client.mkdir("root", parent, { parents: true });
		if (await client.exists("root", relTarget)) {
			throw new DropError("incomplete", "That item already exists");
		}
		await client.copyTree(from, relTarget);
	}

	/**
	 * Removes the item folder `items/<itemId>` of a commit neo recorded (the id was in the upload's row before the commit wrote
	 * anything). Says whether there was something to remove. The id is one neo made, never a name read from the share. The file
	 * process does the delete, and it cannot see anything but the Drop root, so a swap on the share cannot take the delete
	 * anywhere else.
	 */
	async removeItemFolder(itemId: string): Promise<boolean> {
		if (!ITEM_ID.test(itemId)) throw new DropError("bad-input", "Bad item id");
		const { client } = await this.files();
		return client.rmTree("root", `${ITEMS}/${itemId}`);
	}

	/** Deletes a file or folder below the root. A path that is already gone is fine. */
	async remove(relPath: string): Promise<void> {
		const { client } = await this.files();
		await client.rmTree("root", relPath);
	}

	/** Removes a staging folder (an aborted or stale upload). */
	async removeStaging(stagingPath: string): Promise<void> {
		const { client, staging } = await this.files();
		await client.rmTree("staging", stagedRel(staging, stagingPath));
	}

	/**
	 * Removes the folders of staging that no upload session names (`known`) and that were last touched before `cutoff`: what a
	 * crash left between making a folder and writing its row. Returns how many it removed.
	 */
	async sweepStaging(
		known: ReadonlySet<string>,
		cutoff: number,
	): Promise<number> {
		const { client } = await this.files();
		const entries = await client.list("staging", "");
		let removed = 0;
		for (const entry of entries) {
			if (known.has(entry.name) || entry.mtimeMs >= cutoff) continue;
			if (await client.rmTree("staging", entry.name)) removed++;
		}
		return removed;
	}

	/**
	 * Opens one regular file below the root for reading. The path may not contain `..`, and not one of its parts may be a
	 * symlink (the file process opens the file with O_NOFOLLOW).
	 */
	async openRead(
		relPath: string,
		range?: { start: number; end: number },
	): Promise<{ stream: Readable; size: number }> {
		const { client } = await this.files();
		return client.read("root", relPath, range);
	}

	/** The first bytes of a file, and the size of all of it. */
	async headOf(
		relPath: string,
		bytes: number,
	): Promise<{ head: Buffer; size: number }> {
		const { stream, size } = await this.openRead(relPath, {
			start: 0,
			end: bytes - 1,
		});
		const parts: Buffer[] = [];
		for await (const part of stream) parts.push(part as Buffer);
		return { head: Buffer.concat(parts), size };
	}

	/** The regular files of a folder below the root (paths below it and sizes), at most `limit` of them; `total` counts all. */
	async listFiles(
		relDir: string,
		limit: number,
	): Promise<{ files: { path: string; size: number }[]; total: number }> {
		const { client } = await this.files();
		const walked = await client.walk("root", relDir);
		const all = walked.entries.filter((e) => e.type === "file");
		return {
			files: all.slice(0, limit).map((e) => ({ path: e.path, size: e.size })),
			total: all.length,
		};
	}

	/**
	 * A zip (store mode, nothing is compressed, so the length is known up front) of a folder below the root. Only regular
	 * files and folders go in: symlinks and special files (FIFOs, sockets, devices) are left out and counted.
	 * `topName` puts everything under a folder of that name inside the archive.
	 */
	async zipStream(relDir: string, topName?: string): Promise<ZipResult> {
		const { client } = await this.files();
		const parts: ZipParts = { items: [], sources: new Map(), skipped: 0 };
		await addFolder(client, parts, relDir, topName);
		return zipOf(client, parts);
	}

	/**
	 * A zip of several items, each under its own name; a name that is there twice gets a number. An item that is gone by now
	 * is left out and counted.
	 */
	async zipItems(
		list: readonly { relPath: string; name: string; folder: boolean }[],
	): Promise<ZipResult> {
		const { client } = await this.files();
		const parts: ZipParts = { items: [], sources: new Map(), skipped: 0 };
		const taken = takenNames();
		for (const { relPath, name, folder } of list) {
			try {
				if (folder) {
					await addFolder(client, parts, relPath, freeName(name, taken));
					continue;
				}
				const info = await client.stat("root", relPath);
				if (info.type !== "file") {
					parts.skipped++;
					continue;
				}
				const free = freeName(name, taken);
				parts.items.push({
					name: free,
					size: info.size,
					mtimeMs: info.mtimeMs,
					mode: 0o644,
				});
				parts.sources.set(free, relPath);
			} catch (error) {
				if (!(error instanceof DropError && error.reason === "not-found"))
					throw error;
				parts.skipped++;
			}
		}
		return zipOf(client, parts);
	}

	/**
	 * The folders of `items` that nothing knows (`isKnown`: an item row, a recorded commit, or a copy in progress) and that were
	 * last touched before `cutoff`. On the local root (neo's own folder, nobody else writes there) they are removed: what a crash
	 * left between moving an upload into place and writing its row. On a NAS they are only counted (`unknown`) and left alone:
	 * other machines write to a share, and a name read from it is never deleted (a recorded commit's folder is removed by its id,
	 * see `removeItemFolder`). The same on a data disk: what lies there may be the Drop of an earlier system.
	 *
	 * `items` must be a real folder of this root on the same device. Another machine can write to a NAS, and a link put in its
	 * place would make this walk somewhere else; that is refused, nothing is read or removed. `isKnown` is asked per folder,
	 * after the listing and right before the delete: an item copied into place after the listing is never in it, and one listed
	 * has had its row written already (the copy and the insert have no I/O between them).
	 */
	async sweepItems(
		isKnown: (id: string) => boolean,
		cutoff: number,
	): Promise<{ removed: number; unknown: number }> {
		const { client, root } = await this.files();
		const local = root.kind === "local";
		const info = await client.statOrNone("root", ITEMS);
		if (!info) return { removed: 0, unknown: 0 };
		const rootInfo = await client.stat("root", "");
		if (info.type !== "dir" || info.dev !== rootInfo.dev) {
			throw forbidden("The items folder is not a folder of the Drop root");
		}
		const entries = await client.list("root", ITEMS);
		let removed = 0;
		let unknown = 0;
		for (const entry of entries) {
			// Only names neo makes; anything else is somebody else's and is left alone.
			if (!ITEM_ID.test(entry.name)) continue;
			if (entry.mtimeMs >= cutoff) continue;
			if (isKnown(entry.name)) continue;
			if (!local) {
				unknown++;
				continue;
			}
			await this.remove(`${ITEMS}/${entry.name}`);
			removed++;
		}
		return { removed, unknown };
	}

	/**
	 * Refuses (QUOTA) an upload that would not fit on the local disk it is staged on, with a margin of 2 GiB: the disk also holds
	 * neo's database, the VM disks and the backups, and filling it stops all of them. The other uploads that are still open have
	 * promised bytes too: what they have not written yet (declared size less what arrived; what arrived is already off the free
	 * space) counts as taken.
	 */
	async assertStagingSpace(bytes: number): Promise<void> {
		const { client, staging } = await this.files();
		const free = this.deps.freeBytes
			? await this.deps.freeBytes(staging)
			: (await client.statfs("staging")).freeBytes;
		// After the `await`, so that an upload that began meanwhile is counted.
		const pending =
			this.deps.db
				.select({
					n: sql<number>`coalesce(sum(max(${dropUpload.declaredSize} - ${dropUpload.received}, 0)), 0)`,
				})
				.from(dropUpload)
				.where(isNull(dropUpload.committedAt))
				.get()?.n ?? 0;
		if (free - pending < bytes + STAGING_MARGIN_BYTES) {
			throw new DropError(
				"quota",
				"The neod host does not have enough free disk space to take this upload",
			);
		}
		await this.assertDiskSpace(bytes);
	}

	/**
	 * The same for a data disk with the Drop folder, which machines, apps and Docker's images can be on too: with the margin, and all
	 * that the open uploads will still copy to it (`bytes`: one that is not among them yet). Asked when an upload begins and again
	 * right before its copy, as something else may have filled the disk. The sentence is also a guest's: it names no disk.
	 */
	async assertDiskSpace(bytes = 0): Promise<void> {
		if (this.deps.settings().target.kind !== "disk") return;
		const { client, root } = await this.files();
		const free = this.deps.freeBytes
			? await this.deps.freeBytes(root.path)
			: (await client.statfs("root")).freeBytes;
		const open =
			this.deps.db
				.select({
					n: sql<number>`coalesce(sum(${dropUpload.declaredSize}), 0)`,
				})
				.from(dropUpload)
				.where(isNull(dropUpload.committedAt))
				.get()?.n ?? 0;
		if (free - open < bytes + STAGING_MARGIN_BYTES)
			throw new DropError("quota", "There is not enough room left in Drop");
	}

	// ---------------------------------------------------------------------------------------------------------------------
	// The files of one upload, in its staging folder (`<stagingDir>/files/<path>`)

	/** The folder of the upload's files exists and is a real folder, not a link someone put in its place. */
	async stagedEnsure(stagingDir: string): Promise<void> {
		const { client, staging } = await this.files();
		await client.mkdir(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}`,
			{
				parents: true,
			},
		);
	}

	/**
	 * Writes the bytes of `body` into the upload's files from `pos` on (`slots`: each file with its start in the concatenation).
	 * More bytes than the files hold is refused (too-large).
	 */
	async stagedWrite(
		stagingDir: string,
		pos: number,
		slots: (SlotSpec & { start: number })[],
		body: AsyncIterable<Uint8Array>,
	): Promise<void> {
		const { client, staging } = await this.files();
		await client.writeSlots(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}`,
			pos,
			slots,
			body,
		);
	}

	/** Cuts the files back: a file is removed when its `size` is 0 and truncated to `size` when it is longer. */
	async stagedTrim(stagingDir: string, files: SlotSpec[]): Promise<void> {
		if (files.length === 0) return;
		const { client, staging } = await this.files();
		await client.trim(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}`,
			files,
		);
	}

	/** Every file is there with exactly its size (empty ones are made); anything else is "incomplete". */
	async stagedVerify(stagingDir: string, files: SlotSpec[]): Promise<void> {
		const { client, staging } = await this.files();
		const result = await client.verify(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}`,
			files,
		);
		if (!result.ok) {
			throw new DropError("incomplete", `${result.path} is not complete`);
		}
	}

	/** The first `length` bytes of one staged file. */
	async stagedHead(
		stagingDir: string,
		path: string,
		length: number,
	): Promise<Buffer> {
		const { client, staging } = await this.files();
		const { stream } = await client.read(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}/${path}`,
			{ start: 0, end: length - 1 },
		);
		const chunks: Buffer[] = [];
		for await (const piece of stream) chunks.push(piece as Buffer);
		return Buffer.concat(chunks);
	}

	/** Creates one new staged file (it must not exist) from `body`, with the folders above it. */
	async stagedCreate(
		stagingDir: string,
		path: string,
		body: AsyncIterable<Uint8Array>,
	): Promise<void> {
		const { client, staging } = await this.files();
		await client.write(
			"staging",
			`${stagedRel(staging, stagingDir)}/${FILES}/${path}`,
			body,
			{ parents: true },
		);
	}
}

/** `abs` below the staging folder as the relative path the file process takes. */
function stagedRel(staging: string, abs: string): string {
	const normal = join(abs);
	const prefix = staging + sep;
	if (!normal.startsWith(prefix) || normal.length === prefix.length) {
		throw forbidden("That is not a staged upload");
	}
	return normal.slice(prefix.length).split(sep).join("/");
}

async function* readAll(
	client: FilesClient,
	path: string,
): AsyncGenerator<Uint8Array> {
	const { stream } = await client.read("root", path);
	for await (const chunk of stream) yield chunk as Buffer;
}
