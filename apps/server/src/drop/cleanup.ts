import { and, eq, isNull, lt, lte } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { dropDevice, dropItem, dropUpload } from "../db/schema.js";
import type { DropItems } from "./items.js";
import type { DropStorage } from "./storage.js";
import type { DropUploads } from "./uploads.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** An upload session nobody finished is dropped after this long. */
export const STALE_UPLOAD_MS = DAY_MS;
/** An item folder without a row is given this long (a commit moves the files, then writes the row) before it goes. */
export const ORPHAN_ITEM_MS = HOUR_MS;
/** A device whose session is gone is forgotten after this long. */
export const STALE_DEVICE_MS = 30 * DAY_MS;

/** A step the later milestones add (frozen copies of links, the items of closed rooms). It returns how many things it removed. */
export interface CleanupHook {
	name: string;
	run(now: number): Promise<number> | number;
}

export interface DropCleanupDeps {
	db: Db;
	storage: DropStorage;
	items: DropItems;
	uploads: DropUploads;
	/** Whether a session is still live (a device of a dead session is forgotten after 30 days). */
	isActive: (sessionId: string) => boolean;
	clock: () => number;
	hooks?: CleanupHook[];
	/** Run before expired guest items are looked for: what moves an item's date (an ended room). */
	before?: (now: number) => Promise<unknown> | unknown;
	/** Whether something still needs an expired guest item (an open link, a waiting send): it stays. */
	keeps?: (itemId: string) => boolean;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface CleanupCounts {
	/** Guest items that expired. */
	items: number;
	/** Upload sessions that were never finished. */
	uploads: number;
	/** Staging folders no upload session knows. */
	staging: number;
	/**
	 * Item folders removed: the recorded folder of a commit that failed or was cut off, and (on the local root only) folders no
	 * row names (a crash between moving an upload into place and writing its row).
	 */
	orphans: number;
	/** Folders in the items folder of a NAS target that neo has no record of: counted, never removed. */
	unknown: number;
	/** Devices of sessions that ended long ago. */
	devices: number;
	/** What each hook removed. */
	hooks: Record<string, number>;
}

/**
 * The hourly clean-up of Drop. It removes: guest items that expired and were not kept, upload sessions that were never finished
 * (with their staging folders), staging folders no session knows, devices of sessions long gone, and whatever the hooks of
 * later milestones remove. Owner items and kept items are never touched. One failure does not stop the rest.
 */
export class DropCleanup {
	private running: Promise<CleanupCounts> | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private unknown = 0;

	constructor(private readonly deps: DropCleanupDeps) {}

	/** How many folders of the NAS target's items folder neo has no record of, as of the last run (0 on a local target). */
	unknownFolders(): number {
		return this.unknown;
	}

	/** One run now. Two calls at once share one run. */
	run(now = this.deps.clock()): Promise<CleanupCounts> {
		this.running ??= this.once(now).finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	/** One run now, then one every hour. */
	start(everyMs = HOUR_MS): void {
		if (this.timer) return;
		void this.run().catch((error) => this.failed("start", error));
		this.timer = setInterval(() => {
			void this.run().catch((error) => this.failed("hourly", error));
		}, everyMs);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	private failed(what: string, error: unknown) {
		this.deps.log?.(`drop clean-up failed (${what})`, {
			name: error instanceof Error ? error.name : "unknown",
		});
	}

	private async once(now: number): Promise<CleanupCounts> {
		const { db, items, uploads } = this.deps;
		const counts: CleanupCounts = {
			items: 0,
			uploads: 0,
			staging: 0,
			orphans: 0,
			unknown: 0,
			devices: 0,
			hooks: {},
		};

		try {
			await this.deps.before?.(now);
		} catch (error) {
			this.failed("item dates", error);
		}

		const expired = db
			.select({ id: dropItem.id })
			.from(dropItem)
			.where(
				and(
					isNull(dropItem.deletedAt),
					eq(dropItem.originBy, "guest"),
					eq(dropItem.kept, false),
					lte(dropItem.expiresAt, now),
				),
			)
			.all();
		for (const { id } of expired) {
			try {
				if (this.deps.keeps?.(id)) continue;
				await items.remove(id);
				counts.items++;
			} catch (error) {
				this.failed("expired item", error);
			}
		}

		try {
			counts.uploads = await uploads.removeOlderThan(now - STALE_UPLOAD_MS);
		} catch (error) {
			this.failed("stale uploads", error);
		}

		try {
			const known = new Set(
				db
					.select({ id: dropUpload.id })
					.from(dropUpload)
					.all()
					.map((r) => r.id),
			);
			counts.staging = await this.deps.storage.sweepStaging(
				known,
				now - STALE_UPLOAD_MS,
			);
		} catch (error) {
			this.failed("staging", error);
		}

		try {
			// By recorded id only (never a name read from the folder): safe on a NAS as well.
			counts.orphans += await uploads.removeLeftovers();
		} catch (error) {
			this.failed("unfinished commits", error);
		}

		try {
			const hasRow = (id: string) =>
				db
					.select({ id: dropItem.id })
					.from(dropItem)
					.where(and(eq(dropItem.id, id), isNull(dropItem.deletedAt)))
					.get() !== undefined;
			// On a NAS this only counts: a folder neo has no record of is left alone.
			const swept = await this.deps.storage.sweepItems(
				(id) => hasRow(id) || uploads.copying(id) || uploads.isRecorded(id),
				now - ORPHAN_ITEM_MS,
			);
			counts.orphans += swept.removed;
			counts.unknown = swept.unknown;
			if (swept.unknown > 0 && swept.unknown !== this.unknown) {
				this.deps.log?.(
					`${swept.unknown} unknown folders in Drop's NAS folder, left alone`,
					{ count: swept.unknown },
				);
			}
			this.unknown = swept.unknown;
		} catch (error) {
			this.failed("orphan items", error);
		}

		for (const row of db
			.select()
			.from(dropDevice)
			.where(lt(dropDevice.lastSeenAt, now - STALE_DEVICE_MS))
			.all()) {
			if (this.deps.isActive(row.sessionId)) continue;
			db.delete(dropDevice).where(eq(dropDevice.id, row.id)).run();
			counts.devices++;
		}

		for (const hook of this.deps.hooks ?? []) {
			try {
				const n = await hook.run(now);
				if (n > 0) counts.hooks[hook.name] = n;
			} catch (error) {
				this.failed(hook.name, error);
			}
		}

		const total =
			counts.items +
			counts.uploads +
			counts.staging +
			counts.orphans +
			counts.devices +
			Object.values(counts.hooks).reduce((a, b) => a + b, 0);
		if (total > 0) {
			writeAudit(db, now, {
				actor: "neo",
				action: "drop.cleanup",
				target: "drop",
				detail: { ...counts },
			});
		}
		return counts;
	}
}
