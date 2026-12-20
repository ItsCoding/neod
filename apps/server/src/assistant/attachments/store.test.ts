import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { testPng } from "../../../../../tests/support/png.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { createStore } from "../store.js";
import { ATTACH, AttachRefused } from "./kinds.js";
import { createUserContent } from "./model.js";
import { createAttachments } from "./store.js";

// The attachment store over the database and a folder, and what the model reads of a stored attachment part.

let dir = "";
let db: ReturnType<typeof openDb>;
const now = 1_000_000;
let chat = "";
let other = "";
const make = () => {
	const store = createStore(db, () => now);
	const attachments = createAttachments({ db, dir, clock: () => now });
	return { store, attachments };
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-attach-"));
	db = openDb(":memory:");
	runMigrations(db);
	const { store } = make();
	chat = store.createChat({ model: "claude-sonnet-5-5", level: "normal" }).id;
	other = store.createChat({ model: "claude-sonnet-5-5", level: "normal" }).id;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("add and bind", () => {
	test("a file is a row and a file named by its id, waiting until a message takes it", async () => {
		const { attachments } = make();
		const png = testPng(4, 4);
		const added = await attachments.add(chat, png, "../x/a.png");
		expect(added).toMatchObject({
			chatId: chat,
			messageId: null,
			name: "a.png",
			kind: "png",
			bytes: png.length,
		});
		expect(existsSync(join(dir, added.id))).toBe(true);
		expect((await attachments.bytesOf(added))?.equals(png)).toBe(true);
	});

	test("an unknown chat is refused and no file is left", async () => {
		const { attachments } = make();
		await expect(
			attachments.add("nope", Buffer.from("x"), "a.txt"),
		).rejects.toThrow(AttachRefused);
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});

	test("bind takes waiting files of the chat, all or none; a message holds at most five", async () => {
		const { attachments, store } = make();
		const a = await attachments.add(chat, Buffer.from("a"), "a.txt");
		const b = await attachments.add(other, Buffer.from("b"), "b.txt");
		const message = store.append(chat, null, {
			role: "user",
			content: [{ type: "text", text: "x" }],
		});
		expect(() => attachments.bind(db, [a.id, b.id], chat, message.id)).toThrow(
			AttachRefused,
		);
		// nothing was bound by the failed call
		expect(attachments.get(a.id)?.messageId).toBeNull();
		attachments.bind(db, [a.id], chat, message.id);
		expect(attachments.get(a.id)?.messageId).toBe(message.id);
		expect(() => attachments.bind(db, [a.id], chat, message.id)).toThrow(
			AttachRefused,
		);
		const many = Array.from(
			{ length: ATTACH.perMessage + 1 },
			(_, i) => `id${i}`,
		);
		expect(() => attachments.bind(db, many, chat, message.id)).toThrow(
			/at most 5/,
		);
		// the same id twice is one file
		const c = await attachments.add(chat, Buffer.from("c"), "c.txt");
		attachments.bind(db, [c.id, c.id], chat, message.id);
		expect(attachments.get(c.id)?.messageId).toBe(message.id);
	});

	test("a chat takes ATTACH.chatPictures pictures and refuses the next one, so the attachments alone never exceed the request bound", async () => {
		const { attachments } = make();
		const png = testPng(1, 1);
		for (let i = 0; i < ATTACH.chatPictures; i++)
			await attachments.add(chat, png, `p${i}.png`);
		await expect(
			attachments.add(chat, png, "one-too-many.png"),
		).rejects.toThrow(AttachRefused);
		// another chat has its own count, and a text file is not a picture
		await attachments.add(other, png, "p.png");
		await attachments.add(chat, Buffer.from("note"), "n.txt");
	});

	test("the text of a text file is cut at the most the model is given, never in a surrogate pair", async () => {
		const { attachments } = make();
		const long = `${"a".repeat(ATTACH.textChars - 1)}\u{1F600}tail`;
		const added = await attachments.add(chat, Buffer.from(long), "long.txt");
		const read = await attachments.textOf(added);
		expect(read?.cut).toBe(true);
		expect(read?.text.length).toBeLessThanOrEqual(ATTACH.textChars);
		expect(read?.text.endsWith("a")).toBe(true);
		const pdf = await attachments.add(chat, Buffer.from("%PDF-1.4 x"), "d.pdf");
		expect(await attachments.textOf(pdf)).toBeUndefined();
	});

	test("a removed or missing file reads as undefined, never as another file", async () => {
		const { attachments } = make();
		const a = await attachments.add(chat, Buffer.from("a"), "a.txt");
		expect(await attachments.removePending(a.id, other)).toBe(false);
		expect(await attachments.removePending(a.id, chat)).toBe(true);
		expect(await attachments.bytesOf(a)).toBeUndefined();
		expect(attachments.get(a.id)).toBeUndefined();
		expect(attachments.get("x")).toBeUndefined();
	});
});

describe("userContent", () => {
	test("a row without a file is left to the default; a file that is gone is a line that says so", async () => {
		const { attachments, store } = make();
		const userContent = createUserContent(attachments);
		const plain = store.append(chat, null, {
			role: "user",
			content: [{ type: "text", text: "hi" }],
		});
		expect(await userContent(plain)).toBeUndefined();
		const a = await attachments.add(chat, Buffer.from("a"), 'a "q" <b>.txt');
		const row = store.append(chat, plain.id, {
			role: "user",
			content: [
				{ type: "text", text: "see" },
				{ type: "attachment", id: a.id, name: a.name, kind: "text", bytes: 1 },
				{
					type: "attachment",
					id: "gone",
					name: "old.png",
					kind: "png",
					bytes: 1,
				},
			],
		});
		const parts = await userContent(row);
		expect(parts?.[0]).toEqual({ type: "text", text: "see" });
		// the name is escaped as an attribute
		expect(JSON.stringify(parts?.[1])).toContain(
			'name=\\"a &quot;q&quot; &lt;b&gt;.txt\\"',
		);
		expect(parts?.[2]).toEqual({
			type: "text",
			text: "[attachment removed: old.png]",
		});
	});
});
