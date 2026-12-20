import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantShot } from "../db/schema.js";

// The screenshot store behind `ToolCtx.shots` (spec 4 and 6): the PNG a step took is a file, and a row says whose it is. The model
// is sent the last three of them (turn.ts); the page keeps every one until its chat is deleted.

/** Where the PNGs live on a real install. A test passes a directory of its own. */
export const SHOTS_DIR = "/var/lib/neo/assistant/shots";

const PNG_SIGNATURE = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** The width and height in a PNG's header, or undefined when the bytes do not start like a PNG. */
export function pngSize(
	png: Buffer,
): { width: number; height: number } | undefined {
	if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE))
		return undefined;
	if (png.subarray(12, 16).toString("latin1") !== "IHDR") return undefined;
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

export interface ShotMeta {
	id: string;
	chatId: string;
	runId: string | null;
	machine: string;
	stepNo: number;
	width: number;
	height: number;
}

export interface Shots {
	/** Writes the PNG (mode 0600) and its row. Bytes that are not a PNG are refused and nothing is written. */
	save(
		png: Buffer,
		meta: {
			chatId: string;
			runId: string | null;
			machine: string;
			stepNo: number;
		},
	): Promise<{ id: string; width: number; height: number }>;
	/** The bytes of a shot, or undefined for an unknown id or a file that is gone. */
	read(id: string): Promise<Buffer | undefined>;
	/** What a shot is (its chat, run, machine and size), for the route that serves it. Never the path. */
	meta(id: string): Promise<ShotMeta | undefined>;
	/** Deletes the files of a chat's shots (the rows go with the chat, by the foreign key) and then the rows. */
	removeChat(chatId: string): Promise<void>;
}

export function createShots(
	db: Db,
	dir: string = SHOTS_DIR,
	clock: () => number = Date.now,
): Shots {
	const row = (id: string) =>
		db.select().from(assistantShot).where(eq(assistantShot.id, id)).get();
	return {
		async save(png, meta) {
			const size = pngSize(png);
			if (!size) throw new NeoError("INVALID", "the screenshot is not a PNG");
			await mkdir(dir, { recursive: true, mode: 0o700 });
			const id = randomUUID();
			const path = join(dir, `${id}.png`);
			// Mode 0600 at creation; a file that is already there is an error, never overwritten.
			await writeFile(path, png, { mode: 0o600, flag: "wx" });
			try {
				db.insert(assistantShot)
					.values({
						id,
						chatId: meta.chatId,
						runId: meta.runId,
						machine: meta.machine,
						stepNo: meta.stepNo,
						width: size.width,
						height: size.height,
						bytes: png.length,
						path,
						createdAt: clock(),
					})
					.run();
			} catch (error) {
				await rm(path, { force: true });
				throw error;
			}
			return { id, ...size };
		},
		async read(id) {
			const found = row(id);
			if (!found) return undefined;
			try {
				return await readFile(found.path);
			} catch {
				return undefined;
			}
		},
		async meta(id) {
			const found = row(id);
			if (!found) return undefined;
			return {
				id: found.id,
				chatId: found.chatId,
				runId: found.runId,
				machine: found.machine,
				stepNo: found.stepNo,
				width: found.width,
				height: found.height,
			};
		},
		async removeChat(chatId) {
			const rows = db
				.select({ id: assistantShot.id, path: assistantShot.path })
				.from(assistantShot)
				.where(eq(assistantShot.chatId, chatId))
				.all();
			for (const found of rows) await rm(found.path, { force: true });
			db.delete(assistantShot).where(eq(assistantShot.chatId, chatId)).run();
		},
	};
}
