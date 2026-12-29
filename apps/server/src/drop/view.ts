import { randomBytes } from "node:crypto";
import { type DropItemView, type DropOrigin, shownName } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropItem } from "../db/schema.js";

export type DropItemRow = typeof dropItem.$inferSelect;

/** A fresh opaque id (96 random bits, base64url). */
export const newDropId = (): string => randomBytes(12).toString("base64url");

/** The origin columns of a row as a `DropOrigin`. */
export function originOf(row: DropItemRow): DropOrigin {
	if (row.originBy === "guest") {
		return {
			by: "guest",
			...(row.originRoomId ? { roomId: row.originRoomId } : {}),
			...(row.originLinkId ? { linkId: row.originLinkId } : {}),
			...(row.originLabel ? { label: row.originLabel } : {}),
		};
	}
	return {
		by: "owner",
		deviceId: row.originDeviceId ?? "",
		...(row.originLabel ? { label: row.originLabel } : {}),
		...(row.originRoomId ? { roomId: row.originRoomId } : {}),
	};
}

/** The origin as the columns of a row. */
export function originColumns(origin: DropOrigin) {
	return origin.by === "owner"
		? {
				originBy: "owner",
				originDeviceId: origin.deviceId,
				originRoomId: origin.roomId ?? null,
				originLinkId: null,
				originLabel: origin.label ?? null,
			}
		: {
				originBy: "guest",
				originDeviceId: null,
				originRoomId: origin.roomId ?? null,
				originLinkId: origin.linkId ?? null,
				originLabel: origin.label ?? null,
			};
}

export function toItemView(row: DropItemRow): DropItemView {
	return {
		id: row.id,
		kind: row.kind as DropItemView["kind"],
		name: shownName(row.name),
		size: row.size,
		...(row.text !== null ? { text: row.text } : {}),
		origin: originOf(row),
		createdAt: row.createdAt,
		kept: row.kept,
		expiresAt: row.expiresAt,
		...(row.fileCount !== null ? { fileCount: row.fileCount } : {}),
	};
}

/** The row of an item that has not been deleted. */
export function liveItem(db: Db, id: string): DropItemRow | undefined {
	const row = db.select().from(dropItem).where(eq(dropItem.id, id)).get();
	return row && row.deletedAt === null ? row : undefined;
}
