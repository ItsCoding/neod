import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import {
	type AppHarness,
	createAppHarness,
	ORIGIN,
	type Session,
	until,
} from "../../test/assistant-app.js";
import { readPolicy, writePolicy } from "../access/policy.js";

// The chat stream route and the run it starts: who may call it, what it answers, and that a run goes on without the browser.

let h: AppHarness;
let owner: Session;
afterEach(async () => {
	await h?.close();
});

async function start(options: Parameters<typeof createAppHarness>[0] = {}) {
	h = await createAppHarness(options);
	owner = await h.login();
}

describe("the answer and the access policy", () => {
	test("is sent no further once the network may not have the Assistant; the run goes on and is stored", async () => {
		await start();
		await h.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = h.app.server.address() as AddressInfo;
		const held = h.fake.holdNext();
		h.fake.script([{ content: [{ type: "text", text: "the late answer" }] }]);
		const chat = await owner.createChat();
		const res = await fetch(
			`http://127.0.0.1:${port}/api/assistant/chats/${chat}/messages`,
			{
				method: "POST",
				headers: owner.headers({ "content-type": "application/json" }),
				body: JSON.stringify({ text: "hi" }),
			},
		);
		expect(res.status).toBe(200);
		const read = res.text().then(
			(text) => text,
			() => "cut off",
		);
		const policy = structuredClone(readPolicy(h.db));
		policy.levels.assistant.lan = "hidden";
		writePolicy(h.db, policy, "owner", h.clock.now);
		const sent = await Promise.race([
			read,
			new Promise<string>((resolve) =>
				setTimeout(() => resolve("still open"), 3000),
			),
		]);
		held.release();
		expect(sent).toBe("cut off");
		// the watching ended, not the run
		await until(() =>
			h.db.$client
				.prepare("select content from assistant_message")
				.all()
				.some((row) => JSON.stringify(row).includes("the late answer")),
		);
	}, 20_000);
});

describe("the stream route", () => {
	test("a signed-in message gets the UI message stream, with the run state and the stored answer", async () => {
		await start();
		h.fake.script([{ content: [{ type: "text", text: "hello there" }] }]);
		const chat = await owner.createChat();
		const res = await owner.send(chat, { text: "hi" });
		expect(res.status).toBe(200);
		expect(String(res.headers["content-type"])).toContain("text/event-stream");
		expect(res.headers["cache-control"]).toBe("no-store");
		const types = res.chunks.map((chunk) => chunk.type);
		expect(types).toContain("start");
		expect(types).toContain("text-delta");
		const states = res.chunks
			.filter((chunk) => chunk.type === "data-run-state")
			.map((chunk) => chunk.data.state);
		expect(states[0]).toBe("running");
		expect(states.at(-1)).toBe("done");
		const detail = await owner.chat(chat);
		expect(detail.messages.map((m) => m.role)).toEqual([
			"user",
			"system",
			"assistant",
		]);
		expect(detail.chat.state).toBe("idle");
		// the owner watched it end, so nothing is left unseen
		expect(detail.chat.needsYou).toBe(false);
		expect(detail.chat.title).toBe("hi");
	});

	test("no cookie is 401, a wrong CSRF token is 403, a foreign Origin and a foreign Host are refused", async () => {
		await start();
		const chat = await owner.createChat();
		const body = { text: "hi" };
		const anonymous = await h.app.inject({
			method: "POST",
			url: `/api/assistant/chats/${chat}/messages`,
			headers: { origin: ORIGIN, "content-type": "application/json" },
			payload: JSON.stringify(body),
		});
		expect(anonymous.statusCode).toBe(401);
		const noCsrf = await owner.send(chat, body, { "x-neo-csrf": undefined });
		expect(noCsrf.status).toBe(403);
		const wrongCsrf = await owner.send(chat, body, { "x-neo-csrf": "nope" });
		expect(wrongCsrf.status).toBe(403);
		const foreignOrigin = await owner.send(chat, body, {
			origin: "https://evil.test",
		});
		expect(foreignOrigin.status).toBe(403);
		const noOrigin = await owner.send(chat, body, { origin: undefined });
		expect(noOrigin.status).toBe(403);
		const foreignHost = await owner.send(chat, body, { host: "evil.test" });
		expect(foreignHost.status).toBe(421);
		// nothing was started by any of them
		expect(h.fake.requests()).toHaveLength(0);
		expect((await owner.chat(chat)).messages).toHaveLength(0);
	});

	test("an unknown chat is 404, a bad body is 400, no key is 412, and none of them stores a message", async () => {
		await start();
		const missing = await owner.send("nope", { text: "hi" });
		expect(missing.status).toBe(404);
		const chat = await owner.createChat();
		expect((await owner.send(chat, {})).status).toBe(400);
		expect((await owner.send(chat, { text: "" })).status).toBe(400);
		expect(
			(
				await owner.send(chat, {
					text: "x",
					attachments: ["a", "b", "c", "d", "e", "f"],
				})
			).status,
		).toBe(400);
		await h.close();
		await start({ apiKey: null });
		const other = await owner.createChat();
		const refused = await owner.send(other, { text: "hi" });
		expect(refused.status).toBe(412);
		expect(JSON.parse(refused.text).error).toMatchObject({
			code: "no_key",
			message: expect.stringContaining("API key"),
		});
		expect((await owner.chat(other)).messages).toHaveLength(0);
	});

	test("with the feature off the route does not exist", async () => {
		await start({ features: ["home"] });
		const res = await owner.send("c", { text: "hi" });
		expect(res.status).toBe(404);
	});

	test("a run goes on and is stored when the browser closes the stream", async () => {
		await start();
		const gate = h.fake.holdNext();
		h.fake.script([{ content: [{ type: "text", text: "still here" }] }]);
		const chat = await owner.createChat();
		const server = await h.app.listen({ port: 0, host: "127.0.0.1" });
		const controller = new AbortController();
		const request = fetch(`${server}/api/assistant/chats/${chat}/messages`, {
			method: "POST",
			headers: {
				...owner.headers(),
				"content-type": "application/json",
				host: new URL(ORIGIN).host,
			},
			body: JSON.stringify({ text: "hi" }),
			signal: controller.signal,
		}).catch(() => undefined);
		await until(() => h.fake.requests().length === 1, 5000, "the model call");
		controller.abort();
		await request;
		// the browser is gone; the model answers now
		gate.release();
		await until(async () => (await owner.chat(chat)).chat.state === "idle");
		const detail = await owner.chat(chat);
		expect(detail.messages.map((m) => m.role)).toEqual([
			"user",
			"system",
			"assistant",
		]);
		expect(detail.messages[2]?.content[0]).toMatchObject({
			text: "still here",
		});
		// nobody watched it end: the chat needs the owner (but opening it just now saw it)
	});
});
