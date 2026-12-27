import { randomUUID } from "node:crypto";
import {
	listHasNotes,
	type MemoryList,
	type MemoryListItem,
	type MemoryListState,
} from "@neo/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memoryDevice, memoryList } from "../db/schema.js";
import { cleanFolder, cleanName } from "./clean.js";

// The lists a computer ticked with the `neod` command. neod only keeps what was ticked and whether the owner confirmed it:
// the answers themselves are the computer's, and reach neod as every answer does, once the computer has taken them over.

export interface Lists {
	/** Takes the place of the computer's earlier list. */
	put(device: string, items: readonly MemoryListItem[]): string;
	state(device: string, id: string): MemoryListState;
	/** What waits for the owner, the oldest first. Lists of removed computers are not among them. */
	waiting(): MemoryList[];
	/** The list `id` where it waits. */
	find(id: string): MemoryList | undefined;
	/**
	 * Undefined where no such list waits (any more). Of the list only the decision is kept, and, where confirmed with
	 * notes, the ids of the folders their import is for.
	 */
	decide(id: string, confirm: boolean): { device: string } | undefined;
	/**
	 * The folders of a confirmed list whose announced notes this computer took over, said after the click. Taken only
	 * where that click asked for the password, and nothing ended it since.
	 */
	took(device: string, id: string, folders: readonly string[]): void;
	/** The folder ids of a confirmed list whose notes' import has not started. */
	notes(device: string): string[] | undefined;
	notesStarted(device: string): void;
	/** Ends a confirmed import of notes that has not started, of one computer or of all. */
	dropNotes(device?: string): void;
	/** A removed computer: its list goes. */
	remove(device: string): void;
	/** Everything goes, and after a restore: what a list allowed then may have been ended since. */
	clear(): void;
}

export function createLists(deps: { db: Db; clock: () => number }): Lists {
	const { db, clock } = deps;

	const waiting = (id?: string): MemoryList[] =>
		db
			.select({
				id: memoryList.id,
				computer: memoryDevice.name,
				createdAt: memoryList.createdAt,
				replaced: memoryList.replaced,
				items: memoryList.items,
			})
			.from(memoryList)
			.innerJoin(memoryDevice, eq(memoryDevice.id, memoryList.deviceId))
			.where(
				and(
					eq(memoryList.state, "waiting"),
					isNull(memoryDevice.revokedAt),
					id === undefined ? undefined : eq(memoryList.id, id),
				),
			)
			.orderBy(memoryList.createdAt)
			.all()
			.map((row) => ({
				...row,
				// as `put` wrote it, from a request the schema took
				items: JSON.parse(row.items) as MemoryListItem[],
			}));

	return {
		put(device, items) {
			const id = randomUUID();
			const before = db
				.select({ state: memoryList.state, notes: memoryList.notes })
				.from(memoryList)
				.where(eq(memoryList.deviceId, device))
				.get();
			const row = {
				deviceId: device,
				id,
				createdAt: clock(),
				items: JSON.stringify(
					items.map((item) => ({
						...item,
						name: cleanName(item.name),
						label: cleanFolder(item.label),
						...(item.folders && { folders: item.folders.map(cleanFolder) }),
					})),
				),
				state: "waiting",
				replaced: before?.state === "waiting",
				// an import confirmed before and not yet started still is
				notes: before?.notes ?? null,
			};
			db.insert(memoryList)
				.values(row)
				.onConflictDoUpdate({ target: memoryList.deviceId, set: row })
				.run();
			return id;
		},

		state(device, id) {
			const row = db
				.select({ state: memoryList.state })
				.from(memoryList)
				.where(and(eq(memoryList.deviceId, device), eq(memoryList.id, id)))
				.get();
			return (row?.state as MemoryListState | undefined) ?? "gone";
		},

		waiting: () => waiting(),
		find: (id) => waiting(id)[0],

		decide(id, confirm) {
			const list = waiting(id)[0];
			if (!list) return undefined;
			const row = db
				.select({ device: memoryList.deviceId, notes: memoryList.notes })
				.from(memoryList)
				.where(eq(memoryList.id, id))
				.get();
			if (!row) return undefined;
			db.update(memoryList)
				.set({
					state: confirm ? "confirmed" : "refused",
					items: "[]",
					// an empty list: the password was asked, and the computer is still to say which folders
					notes:
						confirm && listHasNotes(list.items)
							? (row.notes ?? "[]")
							: row.notes,
				})
				.where(eq(memoryList.id, id))
				.run();
			return { device: row.device };
		},

		notes(device) {
			const row = db
				.select({ notes: memoryList.notes })
				.from(memoryList)
				.where(eq(memoryList.deviceId, device))
				.get();
			const ids = row?.notes ? (JSON.parse(row.notes) as string[]) : [];
			return ids.length > 0 ? ids : undefined;
		},

		took(device, id, folders) {
			const row = db
				.select({ notes: memoryList.notes })
				.from(memoryList)
				.where(
					and(
						eq(memoryList.deviceId, device),
						eq(memoryList.id, id),
						eq(memoryList.state, "confirmed"),
					),
				)
				.get();
			if (!row?.notes) return;
			const before = JSON.parse(row.notes) as string[];
			db.update(memoryList)
				.set({ notes: JSON.stringify([...new Set([...before, ...folders])]) })
				.where(eq(memoryList.deviceId, device))
				.run();
		},

		notesStarted(device) {
			this.dropNotes(device);
		},

		dropNotes(device) {
			db.update(memoryList)
				.set({ notes: null })
				.where(
					device === undefined ? undefined : eq(memoryList.deviceId, device),
				)
				.run();
		},

		remove(device) {
			db.delete(memoryList).where(eq(memoryList.deviceId, device)).run();
		},

		clear() {
			db.delete(memoryList).run();
		},
	};
}
