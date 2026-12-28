import { randomUUID } from "node:crypto";
import {
	type AssistantModel,
	type AutonomyLevel,
	type ChatState,
	currentModelName,
	type MessageRole,
	type MessageStatus,
	NeoError,
	type RunState,
	storedModelName,
} from "@neo/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantChat, assistantMessage, assistantRun } from "../db/schema.js";

// The Assistant's store (spec 4), on SQLite: chats, the message tree with a leaf, the rows of a
// run, step by step. Stored messages are never changed or removed (until their chat is deleted). Everything here is synchronous,
// as better-sqlite3 is; one `append` or `appendMany` is one transaction.

export type StoredChat = typeof assistantChat.$inferSelect;
export type StoredMessage = Omit<
	typeof assistantMessage.$inferSelect,
	"role" | "status"
> & { role: MessageRole; status: MessageStatus };
export type StoredRun = typeof assistantRun.$inferSelect;
/** A message to store; its parent is given by the call. */
export interface NewMessage {
	role: MessageRole;
	content: StoredMessage["content"];
	status?: MessageStatus;
	runId?: string | null;
}

/**
 * A message the model reads nothing in: blank text, and the parts that are for the page only (`error` banners of a run that ended,
 * `data-*` parts). It is the placeholder a cut-short turn leaves.
 */
const isEmpty = (content: StoredMessage["content"]) =>
	content.every(
		(part) =>
			part.type === "error" ||
			part.type.startsWith("data-") ||
			(part.type === "text" &&
				!String((part as { text?: unknown }).text ?? "").trim()),
	);

// The notes already reported as left out. Every turn builds the messages again, so a note that stays out is reported once.
const reportedNotes = new Set<string>();

/**
 * The stored rows the model gets, in order: exactly as stored, without the empty placeholders of cut-short turns. A system note
 * must be last or be followed by an assistant turn (the API refuses it otherwise), so a note whose turn left no answer is left
 * out too, and logged once, unless the empty placeholder of that turn is what follows it. The note being built for the current
 * turn is last, so it is kept.
 */
export function modelRows(
	rows: StoredMessage[],
	log?: (message: string) => void,
): StoredMessage[] {
	const kept = rows.filter((row) => !isEmpty(row.content));
	return kept.filter((row, i) => {
		if (
			row.role !== "system" ||
			i === kept.length - 1 ||
			kept[i + 1]?.role === "assistant"
		)
			return true;
		const next = rows[rows.indexOf(row) + 1];
		if (next && !isEmpty(next.content) && !reportedNotes.has(row.id)) {
			reportedNotes.add(row.id);
			log?.(
				"a system note was left out: it is not followed by an assistant turn",
			);
		}
		return false;
	});
}

const toMessage = (
	row: typeof assistantMessage.$inferSelect,
): StoredMessage => ({
	...row,
	role: row.role as MessageRole,
	status: row.status as MessageStatus,
});

export function createStore(
	db: Db,
	clock: () => number = Date.now,
	newId: () => string = randomUUID,
) {
	// The model is stored under the name an older neod knows (`storedModelName`) and read as today's.
	const chatOf = (row: StoredChat): StoredChat => ({
		...row,
		model: currentModelName(row.model),
	});
	const chatRow = (id: string) => {
		const row = db
			.select()
			.from(assistantChat)
			.where(eq(assistantChat.id, id))
			.get();
		return row && chatOf(row);
	};

	const getMessage = (
		chatId: string,
		id: string,
	): StoredMessage | undefined => {
		const row = db
			.select()
			.from(assistantMessage)
			.where(
				and(eq(assistantMessage.id, id), eq(assistantMessage.chatId, chatId)),
			)
			.get();
		return row && toMessage(row);
	};

	const insert = (
		tx: Pick<Db, "insert" | "update" | "select">,
		chatId: string,
		parentId: string | null,
		message: NewMessage,
	): StoredMessage => {
		if (parentId !== null) {
			const parent = tx
				.select({ id: assistantMessage.id })
				.from(assistantMessage)
				.where(
					and(
						eq(assistantMessage.id, parentId),
						eq(assistantMessage.chatId, chatId),
					),
				)
				.get();
			if (!parent)
				throw new NeoError(
					"NOT_FOUND",
					"the parent message is not in this chat",
				);
		}
		return toMessage(
			tx
				.insert(assistantMessage)
				.values({
					id: newId(),
					chatId,
					parentId,
					role: message.role,
					content: message.content,
					status: message.status ?? "complete",
					runId: message.runId ?? null,
					createdAt: clock(),
				})
				.returning()
				.get(),
		);
	};

	const touch = (
		tx: Pick<Db, "update">,
		chatId: string,
		leafId: string,
	): void => {
		tx.update(assistantChat)
			.set({ leafId, updatedAt: clock() })
			.where(eq(assistantChat.id, chatId))
			.run();
	};

	return {
		createChat(input: {
			model: AssistantModel;
			level: AutonomyLevel;
			title?: string;
		}): StoredChat {
			const now = clock();
			return chatOf(
				db
					.insert(assistantChat)
					.values({
						id: newId(),
						title: input.title ?? "",
						model: storedModelName(input.model),
						level: input.level,
						createdAt: now,
						updatedAt: now,
					})
					.returning()
					.get(),
			);
		},

		getChat: chatRow,

		/** The chats, the latest first. */
		listChats(limit = 200): StoredChat[] {
			return db
				.select()
				.from(assistantChat)
				.orderBy(desc(assistantChat.updatedAt), desc(assistantChat.createdAt))
				.limit(limit)
				.all()
				.map(chatOf);
		},

		setTitle(id: string, title: string): void {
			db.update(assistantChat)
				.set({ title })
				.where(eq(assistantChat.id, id))
				.run();
		},
		setModel(id: string, model: AssistantModel): void {
			db.update(assistantChat)
				.set({ model: storedModelName(model) })
				.where(eq(assistantChat.id, id))
				.run();
		},
		setLevel(id: string, level: AutonomyLevel): void {
			db.update(assistantChat)
				.set({ level })
				.where(eq(assistantChat.id, id))
				.run();
		},
		setChatState(id: string, state: ChatState): void {
			db.update(assistantChat)
				.set({ state })
				.where(eq(assistantChat.id, id))
				.run();
		},
		setNeedsYou(id: string, needsYou: boolean): void {
			db.update(assistantChat)
				.set({ needsYou })
				.where(eq(assistantChat.id, id))
				.run();
		},
		/** "Allow for this chat" (spec 3) for one machine, or a machine this chat created. Idempotent. */
		grantMachine(id: string, machine: string): void {
			const chat = chatRow(id);
			if (!chat || chat.grantedMachines.includes(machine)) return;
			db.update(assistantChat)
				.set({ grantedMachines: [...chat.grantedMachines, machine] })
				.where(eq(assistantChat.id, id))
				.run();
		},
		revokeMachine(id: string, machine: string): void {
			const chat = chatRow(id);
			if (!chat) return;
			db.update(assistantChat)
				.set({
					grantedMachines: chat.grantedMachines.filter((m) => m !== machine),
				})
				.where(eq(assistantChat.id, id))
				.run();
		},
		/** "Allow for this conversation" for web access, or its revoke. */
		setWebGranted(id: string, granted: boolean): void {
			db.update(assistantChat)
				.set({ webGranted: granted })
				.where(eq(assistantChat.id, id))
				.run();
		},
		/** Deletes a chat with its messages, runs, usage rows and attachments (by the foreign keys). Memory keeps its text. */
		deleteChat(id: string): void {
			db.delete(assistantChat).where(eq(assistantChat.id, id)).run();
		},

		createRun(chatId: string): StoredRun {
			return db
				.insert(assistantRun)
				.values({
					id: newId(),
					chatId,
					state: "running",
					startedAt: clock(),
				})
				.returning()
				.get();
		},
		getRun(id: string): StoredRun | undefined {
			return db
				.select()
				.from(assistantRun)
				.where(eq(assistantRun.id, id))
				.get();
		},
		/** The newest run of a chat, if it has one. */
		lastRun(chatId: string): StoredRun | undefined {
			return db
				.select()
				.from(assistantRun)
				.where(eq(assistantRun.chatId, chatId))
				.orderBy(desc(assistantRun.startedAt), desc(sql`rowid`))
				.limit(1)
				.get();
		},
		updateRun(
			id: string,
			patch: { state?: RunState; steps?: number; ended?: boolean },
		): void {
			const set: Partial<typeof assistantRun.$inferInsert> = {};
			if (patch.state !== undefined) set.state = patch.state;
			if (patch.steps !== undefined) set.steps = patch.steps;
			if (patch.ended) set.endedAt = clock();
			if (Object.keys(set).length === 0) return;
			db.update(assistantRun).set(set).where(eq(assistantRun.id, id)).run();
		},

		getMessage,

		/** The messages that answer `parentId` (null: the first messages of the chat), oldest first. */
		children(chatId: string, parentId: string | null): StoredMessage[] {
			return db
				.select()
				.from(assistantMessage)
				.where(
					and(
						eq(assistantMessage.chatId, chatId),
						parentId === null
							? sql`${assistantMessage.parentId} is null`
							: eq(assistantMessage.parentId, parentId),
					),
				)
				.orderBy(asc(assistantMessage.createdAt), asc(sql`rowid`))
				.all()
				.map(toMessage);
		},

		/** Adds a message under its parent and makes it the leaf of the chat. Stored messages are never changed. */
		append(
			chatId: string,
			parentId: string | null,
			message: NewMessage,
		): StoredMessage {
			return db.transaction((tx) => {
				const stored = insert(tx, chatId, parentId, message);
				touch(tx, chatId, stored.id);
				return stored;
			});
		},

		/**
		 * Adds messages as a chain under `parentId`, each under the one before, in one transaction; the last is the leaf. Nothing is
		 * stored if any of them fails. Returns the stored rows in order.
		 */
		appendMany(
			chatId: string,
			parentId: string | null,
			messages: NewMessage[],
		): StoredMessage[] {
			if (messages.length === 0) return [];
			return db.transaction((tx) => {
				let previous = parentId;
				const stored: StoredMessage[] = [];
				for (const message of messages) {
					const row = insert(tx, chatId, previous, message);
					stored.push(row);
					previous = row.id;
				}
				const last = stored[stored.length - 1];
				if (last) touch(tx, chatId, last.id);
				return stored;
			});
		},

		/** Moves the leaf to another message of the chat (the owner picks a branch). */
		setLeaf(chatId: string, leafId: string): void {
			if (!getMessage(chatId, leafId))
				throw new NeoError("NOT_FOUND", "no such message in this chat");
			db.update(assistantChat)
				.set({ leafId })
				.where(eq(assistantChat.id, chatId))
				.run();
		},

		/** The messages from the first one down to `leafId`, oldest first. Empty if the leaf is not in the chat. */
		path(chatId: string, leafId: string): StoredMessage[] {
			const line = db.$client
				.prepare(
					`with recursive line(id, parent_id, depth) as (
						select id, parent_id, 0 from assistant_message where id = ? and chat_id = ?
						union all
						select m.id, m.parent_id, line.depth + 1 from assistant_message m
							join line on m.id = line.parent_id
						where m.chat_id = ?
					)
					select id from line order by depth desc`,
				)
				.pluck()
				.all(leafId, chatId, chatId) as string[];
			if (line.length === 0) return [];
			const byId = new Map(
				db
					.select()
					.from(assistantMessage)
					.where(inArray(assistantMessage.id, line))
					.all()
					.map((row) => [row.id, row]),
			);
			return line.flatMap((id) => {
				const row = byId.get(id);
				return row ? [toMessage(row)] : [];
			});
		},
	};
}

export type Store = ReturnType<typeof createStore>;
