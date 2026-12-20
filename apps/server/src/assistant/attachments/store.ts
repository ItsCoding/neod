import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, count, eq, inArray, isNull, lt, sum } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { assistantAttachment, assistantChat } from "../../db/schema.js";
import {
	ATTACH,
	type AttachmentKind,
	AttachRefused,
	isPicture,
	kindOfMedia,
	MEDIA,
	NO_CHAT,
	safeName,
	sniff,
} from "./kinds.js";

// Attachments of chats: a file the owner sends with a message.
// The bytes are a file named by the row's id; a row waits (`messageId` null) until the message that carries it is sent.

/** Where the files live on a real install. A test passes a directory of its own. */
export const ATTACHMENTS_DIR = "/var/lib/neo/assistant/attachments";

export interface Attachment {
	id: string;
	chatId: string;
	messageId: string | null;
	name: string;
	kind: AttachmentKind;
	bytes: number;
}

export const NOT_WAITING = "That file is not waiting for this message.";
const PICTURE_SIZE = "A picture can be at most 2 MB.";
const FILE_SIZE = "A file can be at most 10 MB.";
const UNKNOWN_KIND =
	"This kind of file cannot be attached. Pictures, PDFs and text files can.";
const PICTURE_BUDGET =
	"This chat holds as many pictures as one conversation can carry. Start a new chat.";
const TOO_MANY = `A message can hold at most ${ATTACH.perMessage} files.`;

type Row = typeof assistantAttachment.$inferSelect;

function toAttachment(row: Row): Attachment | undefined {
	const kind = kindOfMedia(row.mime);
	if (!kind) return undefined;
	return {
		id: row.id,
		chatId: row.chatId,
		messageId: row.messageId,
		name: row.name,
		kind,
		bytes: row.bytes,
	};
}

/** A text cut to the most the model is given, never ending in half of a surrogate pair. */
function cut(text: string): string {
	const kept =
		text.length > ATTACH.textChars ? text.slice(0, ATTACH.textChars) : text;
	const last = kept.charCodeAt(kept.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? kept.slice(0, -1) : kept;
}

export interface AttachmentsDeps {
	db: Db;
	dir?: string;
	clock?: () => number;
	newId?: () => string;
}

export function createAttachments(deps: AttachmentsDeps) {
	const { db } = deps;
	const dir = deps.dir ?? ATTACHMENTS_DIR;
	const clock = deps.clock ?? Date.now;
	const newId = deps.newId ?? randomUUID;
	const pathOf = (id: string) => join(dir, id);

	const rowOf = (id: string): Row | undefined =>
		db
			.select()
			.from(assistantAttachment)
			.where(eq(assistantAttachment.id, id))
			.get();

	const bytesOf = async (
		attachment: Pick<Attachment, "id">,
	): Promise<Buffer | undefined> => {
		const row = rowOf(attachment.id);
		if (!row) return undefined;
		try {
			return await readFile(row.path);
		} catch {
			return undefined;
		}
	};

	return {
		/** Keeps a file sent to a chat as a waiting row. Throws `AttachRefused` with the sentence the owner is shown. */
		async add(
			chatId: string,
			given: Buffer,
			name: string,
		): Promise<Attachment> {
			const kind = sniff(given);
			if (kind === undefined) throw new AttachRefused(UNKNOWN_KIND);
			if (isPicture(kind)) {
				if (given.length > ATTACH.imageBytes)
					throw new AttachRefused(PICTURE_SIZE);
			} else if (given.length > ATTACH.fileBytes) {
				throw new AttachRefused(FILE_SIZE);
			}
			const chat = db
				.select({ id: assistantChat.id })
				.from(assistantChat)
				.where(eq(assistantChat.id, chatId))
				.get();
			if (!chat) throw new AttachRefused(NO_CHAT);

			// The file first, then the row with its checks in one transaction: two uploads at once cannot both pass the budget.
			const id = newId();
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await writeFile(pathOf(id), given, { flag: "wx", mode: 0o600 });
			const stale: string[] = [];
			try {
				const row = db.transaction((tx) => {
					const old = tx
						.delete(assistantAttachment)
						.where(
							and(
								eq(assistantAttachment.chatId, chatId),
								isNull(assistantAttachment.messageId),
								lt(
									assistantAttachment.createdAt,
									clock() - ATTACH.pendingHours * 3_600_000,
								),
							),
						)
						.returning({ id: assistantAttachment.id })
						.all();
					for (const item of old) stale.push(item.id);
					if (isPicture(kind)) {
						const held = tx
							.select({
								total: sum(assistantAttachment.bytes),
								pictures: count(),
							})
							.from(assistantAttachment)
							.where(
								and(
									eq(assistantAttachment.chatId, chatId),
									inArray(
										assistantAttachment.mime,
										(["png", "jpeg", "gif", "webp"] as const).map(
											(picture) => MEDIA[picture],
										),
									),
								),
							)
							.get();
						if (
							Number(held?.total ?? 0) + given.length > ATTACH.chatImageBytes ||
							(held?.pictures ?? 0) >= ATTACH.chatPictures
						)
							throw new AttachRefused(PICTURE_BUDGET);
					}
					return tx
						.insert(assistantAttachment)
						.values({
							id,
							chatId,
							messageId: null,
							name: safeName(name),
							mime: MEDIA[kind],
							bytes: given.length,
							path: pathOf(id),
							createdAt: clock(),
						})
						.returning()
						.get();
				});
				await Promise.all(stale.map((old) => rm(pathOf(old), { force: true })));
				const kept = toAttachment(row);
				if (!kept) throw new AttachRefused(UNKNOWN_KIND);
				return kept;
			} catch (error) {
				await rm(pathOf(id), { force: true });
				throw error;
			}
		},

		get(id: string): Attachment | undefined {
			const row = rowOf(id);
			return row && toAttachment(row);
		},

		/** The bytes of a file, or undefined when the file on disk is gone. */
		bytesOf,

		/** The text of a text file, cut at the most the model is given; undefined for another kind or a file that is gone. */
		async textOf(
			attachment: Pick<Attachment, "id" | "kind">,
		): Promise<{ text: string; cut: boolean } | undefined> {
			if (attachment.kind !== "text") return undefined;
			const bytes = await bytesOf(attachment);
			if (!bytes) return undefined;
			const full = new TextDecoder("utf-8").decode(bytes);
			const text = cut(full);
			return { text, cut: text.length < full.length };
		},

		/**
		 * Binds waiting files of this chat to the message, inside the caller's transaction. Throws `AttachRefused` and binds nothing
		 * unless every id is a waiting file of this chat.
		 */
		bind(
			tx: Pick<Db, "select" | "update">,
			ids: string[],
			chatId: string,
			messageId: string,
		): void {
			const wanted = [...new Set(ids)];
			if (wanted.length > ATTACH.perMessage) throw new AttachRefused(TOO_MANY);
			if (wanted.length === 0) return;
			const waiting = tx
				.select({ id: assistantAttachment.id })
				.from(assistantAttachment)
				.where(
					and(
						inArray(assistantAttachment.id, wanted),
						eq(assistantAttachment.chatId, chatId),
						isNull(assistantAttachment.messageId),
					),
				)
				.all();
			if (waiting.length !== wanted.length)
				throw new AttachRefused(NOT_WAITING);
			tx.update(assistantAttachment)
				.set({ messageId })
				.where(
					and(
						inArray(assistantAttachment.id, wanted),
						eq(assistantAttachment.chatId, chatId),
					),
				)
				.run();
		},

		/** Removes a waiting file of this chat. False when there is no such waiting file. */
		async removePending(id: string, chatId: string): Promise<boolean> {
			const removed = db
				.delete(assistantAttachment)
				.where(
					and(
						eq(assistantAttachment.id, id),
						eq(assistantAttachment.chatId, chatId),
						isNull(assistantAttachment.messageId),
					),
				)
				.returning({ id: assistantAttachment.id })
				.all();
			if (removed.length === 0) return false;
			await rm(pathOf(id), { force: true });
			return true;
		},

		/** The files of a chat that is about to be deleted (the rows go with it, by the foreign key). */
		async removeFilesOf(chatId: string): Promise<void> {
			const rows = db
				.select({ id: assistantAttachment.id })
				.from(assistantAttachment)
				.where(eq(assistantAttachment.chatId, chatId))
				.all();
			await Promise.all(rows.map((row) => rm(pathOf(row.id), { force: true })));
		},
	};
}

export type Attachments = ReturnType<typeof createAttachments>;
