import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { picturesOf } from "../../../../../tests/support/fake-anthropic/rules.js";
import { testPng } from "../../../../../tests/support/png.js";
import {
	type AppHarness,
	createAppHarness,
	ORIGIN,
	type Session,
} from "../../../test/assistant-app.js";
import { assistantChat, assistantMessage } from "../../db/schema.js";
import { ATTACH } from "./kinds.js";

// Files and pictures sent with a message: who may upload, what is taken (by the bytes, not the name or the claimed type), the limits,
// and what the model reads of them.

let h: AppHarness;
let owner: Session;
let chat: string;
afterEach(async () => {
	await h?.close();
});

async function start() {
	h = await createAppHarness();
	owner = await h.login();
	chat = await owner.createChat();
}

const filesOnDisk = () =>
	existsSync(join(h.dir, "attachments"))
		? readdirSync(join(h.dir, "attachments"))
		: [];
const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 1)]);
/** A PNG of exactly this many bytes (the header, then padding): what a size limit is checked against. */
const pngOfSize = (bytes: number) =>
	Buffer.concat([
		testPng(8, 8),
		Buffer.alloc(Math.max(0, bytes - testPng(8, 8).length), 7),
	]);

describe("the upload", () => {
	test("a picture, a text file and a PDF are taken by their bytes, whatever the name says", async () => {
		await start();
		const png = await owner.upload(chat, testPng(10, 10), "notes.txt");
		expect(png.status).toBe(201);
		expect(png.body).toMatchObject({ kind: "png", name: "notes.txt" });
		const text = await owner.upload(
			chat,
			Buffer.from("just words\n"),
			"pic.png",
		);
		expect(text.body).toMatchObject({
			kind: "text",
			name: "pic.png",
			bytes: 11,
		});
		const pdf = await owner.upload(chat, PDF, "doc.pdf");
		expect(pdf.body.kind).toBe("pdf");
		// a file named by its id on disk, never by the owner's name
		expect(filesOnDisk().sort()).toEqual(
			[png.body.id, text.body.id, pdf.body.id].sort(),
		);
	});

	test("what is not a picture, a PDF or text is refused with a sentence", async () => {
		await start();
		const binary = await owner.upload(
			chat,
			Buffer.from([0, 1, 2, 3, 255, 254, 0, 9]),
			"a.bin",
		);
		expect(binary.status).toBe(400);
		expect(binary.body.error).toContain("cannot be attached");
		const empty = await owner.upload(chat, Buffer.alloc(0), "a.txt");
		expect(empty.status).toBe(400);
		expect(filesOnDisk()).toEqual([]);
	});

	test("the name is only a name: a path is cut to its last part", async () => {
		await start();
		const res = await owner.upload(chat, Buffer.from("x"), "../../etc/passwd");
		expect(res.body.name).toBe("passwd");
		const bad = await owner.upload(chat, Buffer.from("x"), "ok.txt", {
			"x-file-name": "%E0%A4%A",
		});
		expect(bad.status).toBe(400);
		const none = await owner.upload(chat, Buffer.from("x"), "ok.txt", {
			"x-file-name": undefined,
		});
		expect(none.status).toBe(400);
	});

	test("limits: a picture over 2 MB, a file over 10 MB, and a chat's picture budget", async () => {
		await start();
		const big = await owner.upload(
			chat,
			pngOfSize(ATTACH.imageBytes + 1),
			"big.png",
		);
		expect(big.status).toBe(400);
		expect(big.body.error).toBe("A picture can be at most 2 MB.");
		const huge = await owner.upload(
			chat,
			Buffer.alloc(ATTACH.fileBytes + 1, "a"),
			"huge.txt",
		);
		expect(huge.status).toBe(413);
		expect(filesOnDisk()).toEqual([]);
		// 8 pictures of 2 MB are the 16 MB a chat holds; the ninth is refused
		for (let i = 0; i < 8; i++) {
			const ok = await owner.upload(
				chat,
				pngOfSize(ATTACH.imageBytes),
				`p${i}.png`,
			);
			expect(ok.status, `picture ${i}`).toBe(201);
		}
		const ninth = await owner.upload(
			chat,
			pngOfSize(ATTACH.imageBytes),
			"p9.png",
		);
		expect(ninth.status).toBe(400);
		expect(ninth.body.error).toContain("as many pictures");
		expect(filesOnDisk()).toHaveLength(8);
	});

	test("who may upload: a session, the CSRF token, the allowed origin, a real chat, a name, octet-stream", async () => {
		await start();
		const body = Buffer.from("x");
		const anonymous = await owner.upload(chat, body, "a.txt", {
			cookie: "neo_session=bad",
		});
		expect(anonymous.status).toBe(401);
		const noCsrf = await owner.upload(chat, body, "a.txt", {
			"x-neo-csrf": undefined,
		});
		expect(noCsrf.status).toBe(403);
		const foreign = await owner.upload(chat, body, "a.txt", {
			origin: "https://evil.test",
		});
		expect(foreign.status).toBe(403);
		const noOrigin = await owner.upload(chat, body, "a.txt", {
			origin: undefined,
		});
		expect(noOrigin.status).toBe(403);
		const missing = await owner.upload("no-such-chat", body, "a.txt");
		expect(missing.status).toBe(404);
		const wrongType = await owner.upload(chat, body, "a.txt", {
			"content-type": "text/plain",
		});
		expect(wrongType.status).toBe(415);
		const form = await owner.upload(chat, body, "a.txt", {
			"content-type": "multipart/form-data; boundary=x",
		});
		expect(form.status).toBe(415);
		expect(filesOnDisk()).toEqual([]);
	});

	test("with the feature off there is no route", async () => {
		h = await createAppHarness({ features: ["home"] });
		owner = await h.login();
		const res = await owner.upload("c", Buffer.from("x"));
		expect(res.status).toBe(404);
	});

	test("a waiting file nobody sent is removed by the next upload after a day", async () => {
		await start();
		const old = await owner.upload(chat, Buffer.from("old"), "old.txt");
		h.clock.now += (ATTACH.pendingHours + 1) * 3_600_000;
		await owner.upload(chat, Buffer.from("new"), "new.txt");
		expect(filesOnDisk()).toHaveLength(1);
		expect((await getFile(old.body.id)).statusCode).toBe(404);
	});
});

const getFile = (id: string) =>
	h.app.inject({
		url: `/api/assistant/attachments/${id}`,
		headers: { cookie: owner.cookie, origin: ORIGIN },
	});

describe("sending files with a message", () => {
	test("a picture reaches the model as an image part and the stored message names it", async () => {
		await start();
		const png = testPng(30, 20, 5);
		const up = await owner.upload(chat, png, "shot.png");
		h.fake.script([{ content: [{ type: "text", text: "I see it" }] }]);
		const res = await owner.send(chat, {
			text: "what is this?",
			attachments: [up.body.id],
		});
		expect(res.status).toBe(200);
		const [picture] = picturesOf(
			h.fake.requests()[0]?.body ?? { messages: [] },
		);
		const data = (picture?.block as { source?: { data?: string } } | undefined)
			?.source?.data;
		expect(Buffer.from(data ?? "", "base64").equals(png)).toBe(true);
		const detail = await owner.chat(chat);
		const user = detail.messages.find((m) => m.role === "user");
		expect(user?.content).toEqual([
			{ type: "text", text: "what is this?" },
			{
				type: "attachment",
				id: up.body.id,
				name: "shot.png",
				kind: "png",
				bytes: png.length,
			},
		]);
		// no bytes in the stored row
		expect(JSON.stringify(detail.messages)).not.toContain(
			png.toString("base64").slice(20, 60),
		);
	});

	test("a text file is fenced as a block of the owner's material; a PDF is a note", async () => {
		await start();
		const text = await owner.upload(
			chat,
			Buffer.from("line one\nline two\n"),
			"log.txt",
		);
		const pdf = await owner.upload(chat, PDF, "doc.pdf");
		h.fake.script([{ content: [{ type: "text", text: "read" }] }]);
		await owner.send(chat, { attachments: [text.body.id, pdf.body.id] });
		const body = JSON.stringify(h.fake.requests()[0]?.body.messages);
		expect(body).toMatch(
			/<attachment-[0-9a-f]{8} name=\\"log.txt\\" kind=\\"text\\">\\nline one\\nline two/,
		);
		expect(body).toContain("[attached file: doc.pdf (pdf");
		// the system prompt says what such a block is
		expect(JSON.stringify(h.fake.requests()[0]?.body)).toContain(
			"`<attachment-`",
		);
		// a message of files only is named after its first file
		expect((await owner.chat(chat)).chat).toMatchObject({ title: "log.txt" });
	});

	test("a file of another chat, an unknown file and a file already sent are refused, and nothing is stored", async () => {
		await start();
		const other = await owner.createChat();
		const foreign = await owner.upload(
			other,
			Buffer.from("not yours"),
			"f.txt",
		);
		const mine = await owner.upload(chat, Buffer.from("mine"), "m.txt");
		for (const id of [foreign.body.id, "nonexistent"]) {
			const res = await owner.send(chat, { text: "x", attachments: [id] });
			expect(res.status).toBe(400);
			expect(JSON.parse(res.text).error).toMatchObject({
				code: "bad_attachment",
				message: expect.stringContaining("not waiting"),
			});
		}
		expect((await owner.chat(chat)).messages).toHaveLength(0);
		expect(h.fake.requests()).toHaveLength(0);
		h.fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		expect(
			(await owner.send(chat, { text: "x", attachments: [mine.body.id] }))
				.status,
		).toBe(200);
		const again = await owner.send(chat, {
			text: "y",
			attachments: [mine.body.id],
		});
		expect(again.status).toBe(400);
	});

	test("five files go with one message", async () => {
		await start();
		const ids: string[] = [];
		for (let i = 0; i < ATTACH.perMessage; i++)
			ids.push(
				(await owner.upload(chat, Buffer.from(`file ${i}`), `f${i}.txt`)).body
					.id,
			);
		h.fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		const res = await owner.send(chat, { text: "all", attachments: ids });
		expect(res.status).toBe(200);
	});

	test("a stored attachment of another chat is not read, whatever a message says", async () => {
		await start();
		const other = await owner.createChat();
		const foreign = await owner.upload(
			other,
			Buffer.from("SECRET OF ANOTHER CHAT"),
			"f.txt",
		);
		// a part the owner cannot make through the API: the store is written to directly
		const id = foreign.body.id as string;
		h.fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		const sentinel = await owner.send(chat, { text: "hello" });
		expect(sentinel.status).toBe(200);
		// forge the row under the chat's leaf
		const detail = await owner.chat(chat);
		const leaf = detail.messages.at(-1);
		h.db
			.insert(assistantMessage)
			.values({
				id: "forged",
				chatId: chat,
				parentId: leaf?.id ?? null,
				role: "user",
				content: [
					{ type: "attachment", id, name: "f.txt", kind: "text", bytes: 3 },
				],
				status: "complete",
				runId: null,
				createdAt: h.clock.now + 5,
			})
			.run();
		h.db
			.update(assistantChat)
			.set({ leafId: "forged" })
			.where(eq(assistantChat.id, chat))
			.run();
		h.fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		await owner.send(chat, { parentId: "forged" });
		const sent = JSON.stringify(h.fake.requests().at(-1)?.body);
		expect(sent).not.toContain("SECRET OF ANOTHER CHAT");
		expect(sent).toContain("[attachment removed: f.txt]");
	});
});

describe("serving and removing a file", () => {
	test("a waiting file can be deleted, a sent one cannot; both need the session", async () => {
		await start();
		const waiting = await owner.upload(chat, Buffer.from("w"), "w.txt");
		const sent = await owner.upload(chat, Buffer.from("s"), "s.txt");
		h.fake.script([{ content: [{ type: "text", text: "ok" }] }]);
		await owner.send(chat, { text: "x", attachments: [sent.body.id] });
		const del = (id: string, extra: Record<string, string> = {}) =>
			h.app.inject({
				method: "DELETE",
				url: `/api/assistant/attachments/${id}`,
				headers: { ...owner.headers(), ...extra },
			});
		expect(
			(await del(waiting.body.id, { cookie: "neo_session=bad" })).statusCode,
		).toBe(401);
		expect(
			(await del(waiting.body.id, { "x-neo-csrf": "nope" })).statusCode,
		).toBe(403);
		expect((await del(sent.body.id)).statusCode).toBe(404);
		expect((await del(waiting.body.id)).statusCode).toBe(200);
		expect((await del(waiting.body.id)).statusCode).toBe(404);
		expect(existsSync(join(h.dir, "attachments", waiting.body.id))).toBe(false);
		expect(existsSync(join(h.dir, "attachments", sent.body.id))).toBe(true);
	});

	test("a file is served with the type of its kind, as a download unless it is a picture, and sandboxed", async () => {
		await start();
		const html = Buffer.from("<script>alert(1)</script>");
		const text = await owner.upload(chat, html, "page.html");
		const png = await owner.upload(chat, testPng(5, 5), "p.png");
		const t = await getFile(text.body.id);
		expect(t.statusCode).toBe(200);
		expect(t.headers["content-type"]).toBe("text/plain; charset=utf-8");
		expect(String(t.headers["content-disposition"])).toContain("attachment");
		expect(t.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox",
		);
		expect(t.headers["x-content-type-options"]).toBe("nosniff");
		expect(Buffer.from(t.rawPayload).equals(html)).toBe(true);
		const p = await getFile(png.body.id);
		expect(p.headers["content-type"]).toBe("image/png");
		expect(p.headers["content-disposition"]).toBe("inline");
		// session, and an id that is not one
		const anonymous = await h.app.inject({
			url: `/api/assistant/attachments/${text.body.id}`,
		});
		expect(anonymous.statusCode).toBe(401);
		expect((await getFile("nope")).statusCode).toBe(404);
		expect(
			(await getFile("00000000-0000-0000-0000-000000000000")).statusCode,
		).toBe(404);
	});

	test("deleting a chat deletes its files", async () => {
		await start();
		await owner.upload(chat, Buffer.from("a"), "a.txt");
		expect(filesOnDisk()).toHaveLength(1);
		await owner.mutate("assistant.chats.remove", { id: chat });
		expect(filesOnDisk()).toHaveLength(0);
	});
});
