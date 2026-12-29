import {
	DROP_GUEST_KEEP_DAYS,
	type DropItemView,
	type DropListInput,
	type DropListOutput,
	type DropOrigin,
	type DropSendView,
	TEXT_MAX_BYTES,
} from "@neo/shared";
import { and, desc, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropItem, dropSend } from "../db/schema.js";
import { DropError } from "./errors.js";
import type { DropEvents } from "./events.js";
import type { DropStorage } from "./storage.js";
import {
	type DropItemRow,
	liveItem,
	newDropId,
	originColumns,
	toItemView,
} from "./view.js";

const KEEP_MS = DROP_GUEST_KEEP_DAYS * 24 * 60 * 60 * 1000;
/** The most items one "Download all" of the owner takes. */
const RECEIVED_ZIP_MAX = 5000;

/**
 * The guest items that are owed a later date when their link or room ended at `end`: still there, not kept, not yet due
 * at that moment, and due before the days after it are over. An item that was already due is not brought back.
 */
export const heldAfter = (end: SQL<number>) =>
	and(
		isNull(dropItem.deletedAt),
		eq(dropItem.originBy, "guest"),
		eq(dropItem.kept, false),
		sql`${dropItem.expiresAt} > ${end}`,
		sql`${dropItem.expiresAt} < ${end} + ${KEEP_MS}`,
	);

export interface DropItemsDeps {
	db: Db;
	storage: DropStorage;
	events: DropEvents;
	clock: () => number;
	/** To which of the owner's devices items were sent (`DropDevices.sendsOf`). */
	sendsOf?: (itemIds: string[]) => Map<string, DropSendView[]>;
}

/** One file of an item, for a copy. */
export interface ItemFile {
	path: string;
	size: number;
	open: () => AsyncIterable<Uint8Array>;
}

/** The name of a text item: its first line, cut short. */
function textName(text: string): string {
	const first = text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters have no place in a name
	const clean = first.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
	const cut = Array.from(clean).slice(0, 80).join("");
	return cut === "" ? "Text" : cut;
}

/** `%`, `_` and the escape character itself mean themselves in a search. */
const likePattern = (query: string) =>
	`%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Item records: the history list, text items, keep and delete. Files arrive through `DropUploads`. */
export class DropItems {
	constructor(private readonly deps: DropItemsDeps) {}

	/** Newest first; a search matches the name and the text. A cursor is `<createdAt>:<id>` of the last item of the page before. */
	list(
		input: Pick<DropListInput, "query" | "cursor" | "limit">,
	): DropListOutput {
		const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
		// A frozen copy made for a link is not part of the history.
		const conditions = [isNull(dropItem.deletedAt), eq(dropItem.hidden, false)];
		const query = input.query?.trim();
		if (query) {
			const pattern = likePattern(query);
			const match = or(
				sql`${dropItem.name} like ${pattern} escape '\\'`,
				sql`${dropItem.text} like ${pattern} escape '\\'`,
			);
			if (match) conditions.push(match);
		}
		if (input.cursor) {
			const at = input.cursor.indexOf(":");
			const createdAt = Number(input.cursor.slice(0, at));
			const id = input.cursor.slice(at + 1);
			if (at < 1 || !Number.isFinite(createdAt) || id === "") {
				throw new DropError("bad-input", "Bad cursor");
			}
			const before = or(
				lt(dropItem.createdAt, createdAt),
				and(eq(dropItem.createdAt, createdAt), lt(dropItem.id, id)),
			);
			if (before) conditions.push(before);
		}
		const rows = this.deps.db
			.select()
			.from(dropItem)
			.where(and(...conditions))
			.orderBy(desc(dropItem.createdAt), desc(dropItem.id))
			.limit(limit + 1)
			.all();
		const page = rows.slice(0, limit);
		const last = page.at(-1);
		return {
			items: this.withSends(page.map(toItemView)),
			nextCursor:
				rows.length > limit && last ? `${last.createdAt}:${last.id}` : null,
		};
	}

	get(id: string): DropItemView | undefined {
		const row = liveItem(this.deps.db, id);
		return row ? this.withSends([toItemView(row)])[0] : undefined;
	}

	/** Gives guest items `DROP_GUEST_KEEP_DAYS` from the day their link or room ended (`end`; see `heldAfter`). */
	hold(ended: readonly { id: string; end: number }[]): void {
		for (const item of ended) {
			this.deps.db
				.update(dropItem)
				.set({ expiresAt: item.end + KEEP_MS })
				.where(eq(dropItem.id, item.id))
				.run();
			this.announce(item.id);
		}
	}

	/** Tells the panel's pages that what it shows of an item changed (a send, or that it arrived). */
	announce(id: string): void {
		const row = liveItem(this.deps.db, id);
		if (!row || row.hidden) return;
		const view = this.withSends([toItemView(row)])[0];
		if (view) this.deps.events.emit("item.panel", view);
	}

	private withSends(views: DropItemView[]): DropItemView[] {
		const sends = this.deps.sendsOf?.(views.map((v) => v.id));
		if (!sends) return views;
		return views.map((view) => {
			const of = sends.get(view.id);
			return of ? { ...view, sends: of } : view;
		});
	}

	/** A text item (a note, a link, a snippet): at most 64 KiB, otherwise 413. URLs are text. */
	async addText(
		text: string,
		origin: DropOrigin,
		expiresAt: number | null = null,
	): Promise<DropItemView> {
		const size = Buffer.byteLength(text, "utf8");
		if (size === 0 || text.trim() === "") {
			throw new DropError("bad-input", "There is no text to keep");
		}
		if (size > TEXT_MAX_BYTES) {
			throw new DropError("too-large", "A text is at most 64 KiB");
		}
		await this.deps.storage.assertRoom(
			size,
			origin.by === "guest" ? "guest" : "owner",
		);
		const guest = origin.by === "guest";
		const row: DropItemRow = {
			id: newDropId(),
			kind: "text",
			name: textName(text),
			size,
			relPath: null,
			text,
			...originColumns(origin),
			createdAt: this.deps.clock(),
			kept: !guest,
			expiresAt: guest ? expiresAt : null,
			deletedAt: null,
			fileCount: null,
			hidden: false,
		};
		this.deps.db.insert(dropItem).values(row).run();
		const view = toItemView(row);
		this.deps.events.emit("item.added", view);
		return view;
	}

	/** A guest item stays until the owner deletes it. An owner item is kept already: nothing changes. */
	keep(id: string): DropItemView {
		const row = liveItem(this.deps.db, id);
		if (!row) throw new DropError("not-found", "No such item");
		if (row.originBy !== "guest" || row.kept) return toItemView(row);
		this.deps.db
			.update(dropItem)
			.set({ kept: true, expiresAt: null })
			.where(eq(dropItem.id, id))
			.run();
		const [view] = this.withSends([
			toItemView({ ...row, kept: true, expiresAt: null }),
		]) as [DropItemView];
		this.deps.events.emit("item.changed", view);
		return view;
	}

	/** The files and folders guests sent through one link or into one room, oldest first: what "Download all" takes. */
	received(from: { link: string } | { room: string }) {
		return this.deps.db
			.select()
			.from(dropItem)
			.where(
				and(
					eq(dropItem.originBy, "guest"),
					"link" in from
						? eq(dropItem.originLinkId, from.link)
						: eq(dropItem.originRoomId, from.room),
					isNull(dropItem.deletedAt),
					eq(dropItem.hidden, false),
				),
			)
			.orderBy(dropItem.createdAt)
			.limit(RECEIVED_ZIP_MAX)
			.all()
			.flatMap((row) =>
				row.kind === "text" || row.relPath === null
					? []
					: [
							{
								relPath: row.relPath,
								name: row.name,
								folder: row.kind === "folder",
							},
						],
			);
	}

	/** The items whose removal has begun: their files go before their row says so. */
	private readonly removing = new Set<string>();

	/** Whether an item is there and nobody is taking it away. */
	there(id: string): boolean {
		return !this.removing.has(id) && liveItem(this.deps.db, id) !== undefined;
	}

	/** Deletes the files, then marks the row deleted (a file that is already gone does not matter). */
	async remove(id: string): Promise<void> {
		const row = liveItem(this.deps.db, id);
		if (!row) throw new DropError("not-found", "No such item");
		this.removing.add(id);
		try {
			await this.removeFiles(row);
			this.deps.db
				.update(dropItem)
				.set({ deletedAt: this.deps.clock(), text: null })
				.where(eq(dropItem.id, id))
				.run();
			this.deps.db.delete(dropSend).where(eq(dropSend.itemId, id)).run();
		} finally {
			this.removing.delete(id);
		}
		this.deps.events.emit("item.removed", id);
	}

	/**
	 * The files of an item, to make a copy of: a single file has the path "", a folder the paths below it. A file is read when
	 * it is opened, not before. More than `limit` files are refused.
	 */
	async filesOf(row: DropItemRow, limit: number): Promise<ItemFile[]> {
		const { relPath } = row;
		if (relPath === null) {
			throw new DropError("bad-input", "That item has no file");
		}
		const { storage } = this.deps;
		const read = (path: string) =>
			async function* (): AsyncGenerator<Uint8Array> {
				const { stream } = await storage.openRead(path);
				try {
					for await (const piece of stream) yield piece as Buffer;
				} finally {
					stream.destroy();
				}
			};
		if (row.kind !== "folder") {
			return [{ path: "", size: row.size, open: read(relPath) }];
		}
		const { files, total } = await storage.listFiles(relPath, limit);
		if (total > limit) {
			throw new DropError("bad-input", "That is too many files for one link");
		}
		return files.map(({ path, size }) => ({
			path,
			size,
			open: read(`${relPath}/${path}`),
		}));
	}

	/** The folder `items/<id>` an item's files live in (text items have none). */
	async removeFiles(row: DropItemRow): Promise<void> {
		if (row.relPath === null) return;
		await this.deps.storage.remove(`items/${row.id}`);
	}
}
