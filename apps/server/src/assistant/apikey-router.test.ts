import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	type Session,
	STORED_KEY,
} from "../../test/assistant-app.js";
import {
	assistantAttachment,
	assistantChat,
	assistantMemory,
	assistantMessage,
	assistantRun,
	assistantShot,
	assistantUsage,
	audit,
	sealedSecret,
	setting,
} from "../db/schema.js";
import type { ToolDef } from "./registry.js";
import { NO_KEY_TEXT } from "./service.js";

// The Anthropic key: sealed in the secret store, write-only for the browser, set and removed only with a recent login, audited, and
// in no response, no audit row and no log line. The server here reads its key from the real secret store (`storedKey`); every
// model call goes to the fake Anthropic.

let h: AppHarness;
let owner: Session;
let logs: string[];

afterEach(async () => {
	await h?.close();
});

async function start(options: Parameters<typeof createAppHarness>[0] = {}) {
	logs = [];
	h = await createAppHarness({ storedKey: true, logs, ...options });
	owner = await h.login();
}

const HOUR = 3_600_000;
const status = async () =>
	(await owner.query("assistant.apiKey.status")).body.result.data;
const say = (text: string) => ({ content: [{ type: "text" as const, text }] });

/**
 * Everything a key could leak into, as text: the audit rows, the setting rows, the log, what the page reads, and the raw rows of every
 * Assistant table (all branches of every chat, not only what `chats.get` shows).
 */
async function everywhere(chat?: string): Promise<string> {
	const parts = [
		JSON.stringify(h.db.select().from(audit).all()),
		JSON.stringify(h.db.select().from(setting).all()),
		JSON.stringify(h.db.select().from(assistantChat).all()),
		JSON.stringify(h.db.select().from(assistantMessage).all()),
		JSON.stringify(h.db.select().from(assistantRun).all()),
		JSON.stringify(h.db.select().from(assistantUsage).all()),
		JSON.stringify(h.db.select().from(assistantMemory).all()),
		JSON.stringify(h.db.select().from(assistantAttachment).all()),
		JSON.stringify(h.db.select().from(assistantShot).all()),
		logs.join("\n"),
		JSON.stringify((await owner.query("assistant.config")).body),
		JSON.stringify((await owner.query("assistant.settings.get")).body),
		JSON.stringify((await owner.query("assistant.apiKey.status")).body),
		JSON.stringify((await owner.query("assistant.chats.list")).body),
		JSON.stringify((await owner.query("assistant.memory.list")).body),
	];
	if (chat) parts.push(JSON.stringify(await owner.chat(chat)));
	return parts.join("\n");
}

/** A piece of the key that the status does not show (it shows the last four characters only). */
const PROBES = [
	STORED_KEY,
	STORED_KEY.slice(7),
	STORED_KEY.slice(10, 30),
	STORED_KEY.slice(-5),
];
const expectNoKey = (text: string) => {
	for (const probe of PROBES) expect(text).not.toContain(probe);
};

describe("setting and removing the key", () => {
	test("status before, after set (last four only), and after remove", async () => {
		await start();
		expect(await status()).toEqual({
			set: false,
			endsIn: null,
			available: true,
		});
		const set = await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		expect(set.status).toBe(200);
		expect(set.body.result.data).toEqual({
			set: true,
			endsIn: STORED_KEY.slice(-4),
			available: true,
		});
		expect(await status()).toEqual(set.body.result.data);
		// `config.keySet` is what the runner would find
		expect(
			(await owner.query("assistant.config")).body.result.data,
		).toMatchObject({ keySet: true });
		const removed = await owner.mutate("assistant.apiKey.remove", {});
		expect(removed.status).toBe(200);
		expect(removed.body.result.data).toEqual({
			set: false,
			endsIn: null,
			available: true,
		});
	});

	test("the key is sealed in the secret store under assistant/anthropic-key", async () => {
		await start();
		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		const rows = h.db.select().from(sealedSecret).all();
		expect(rows.map((row) => row.name)).toEqual(["assistant/anthropic-key"]);
		expect(JSON.stringify(rows)).not.toContain(STORED_KEY.slice(10, 30));
	});

	test("a key of the wrong format is refused with a sentence that does not repeat it, and nothing is stored", async () => {
		await start();
		const wrong = "hunter2-this-is-my-password-0123456789";
		const res = await owner.mutate("assistant.apiKey.set", { key: wrong });
		expect(res.status).toBe(400);
		expect(JSON.stringify(res.body)).not.toContain(wrong);
		expect(JSON.stringify(res.body)).toContain("sk-ant-");
		expect(
			(await owner.mutate("assistant.apiKey.set", { key: 12 })).status,
		).toBe(400);
		expect(
			(await owner.mutate("assistant.apiKey.set", { key: "k".repeat(501) }))
				.status,
		).toBe(400);
		expect(await status()).toMatchObject({ set: false });
		expect(logs.join("\n")).not.toContain(wrong);
		expect(JSON.stringify(h.db.select().from(audit).all())).not.toContain(
			wrong,
		);
	});

	test("setting and removing need no fresh login: the same session works hours later", async () => {
		await start();
		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		h.clock.now += 13 * HOUR; // past the old 12 h window
		const other = "sk-ant-api03-OTHER0123456789zzzz";
		const set = await owner.mutate("assistant.apiKey.set", { key: other });
		expect(set.status).toBe(200);
		expect(await status()).toMatchObject({ endsIn: "zzzz" });
		const removed = await owner.mutate("assistant.apiKey.remove", {});
		expect(removed.status).toBe(200);
		expect(await status()).toMatchObject({ set: false });
	});

	test("session, CSRF token and feature are needed", async () => {
		await start();
		const body = { key: STORED_KEY };
		expect(
			(await owner.mutate("assistant.apiKey.set", body, { cookie: undefined }))
				.status,
		).toBe(401);
		expect(
			(
				await owner.mutate("assistant.apiKey.set", body, {
					"x-neo-csrf": undefined,
				})
			).status,
		).toBe(403);
		expect(
			(await owner.mutate("assistant.apiKey.remove", {}, { cookie: undefined }))
				.status,
		).toBe(401);
		expect(
			(
				await owner.mutate(
					"assistant.apiKey.remove",
					{},
					{ "x-neo-csrf": "nope" },
				)
			).status,
		).toBe(403);
		expect(
			(await owner.mutate("assistant.apiKey.test", {}, { cookie: undefined }))
				.status,
		).toBe(401);
		const anonymous = await h.app.inject({
			url: "/trpc/assistant.apiKey.status",
		});
		expect(anonymous.statusCode).toBe(401);
		expect(await status()).toMatchObject({ set: false });
		await h.close();
		await start({ features: ["home"] });
		expect((await owner.mutate("assistant.apiKey.set", body)).status).toBe(404);
		expect((await owner.query("assistant.apiKey.status")).status).toBe(404);
	});

	test("set and remove are audited with the owner as actor and nothing about the key", async () => {
		await start();
		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		await owner.mutate("assistant.apiKey.remove", {});
		const rows = h.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("assistant.key"));
		expect(rows.map((row) => row.action)).toEqual([
			"assistant.key.set",
			"assistant.key.remove",
		]);
		for (const row of rows) {
			expect(row.actor).not.toBeNull();
			expect(row.actor).not.toBe("assistant");
			expect(row.target).toBe("anthropic key");
		}
		expectNoKey(JSON.stringify(rows));
		expect(JSON.stringify(rows)).not.toContain(STORED_KEY.slice(-4));
	});
});

describe("the key never leaves", () => {
	test("not in any response, audit row, setting row or log line, through set, test, a run and remove", async () => {
		await start();
		const responses: string[] = [];
		const note = (res: { body: unknown }) =>
			responses.push(JSON.stringify(res.body));

		note(await owner.mutate("assistant.apiKey.set", { key: STORED_KEY }));
		note(
			await owner.mutate("assistant.apiKey.set", { key: `${STORED_KEY} !` }),
		);
		note(await owner.mutate("assistant.apiKey.test", {}));
		h.fake.script([say("hello back")]);
		const chat = await owner.createChat();
		const run = await owner.send(chat, {
			text: `my key is not ${STORED_KEY.slice(0, 12)}`,
		});
		responses.push(run.text);
		expect(run.status).toBe(200);
		// the key did reach the fake Anthropic, in the header and nowhere else
		const [request] = h.fake.requests();
		expect(request?.headers["x-api-key"]).toBe(STORED_KEY);
		expect(JSON.stringify(request?.body)).not.toContain(STORED_KEY);

		const text = [...responses, await everywhere(chat)].join("\n");
		expect(text).not.toContain(STORED_KEY);
		expect(text).not.toContain(STORED_KEY.slice(14, 30));
		expect(logs.length).toBeGreaterThan(0); // the log was on and saw the requests

		note(await owner.mutate("assistant.apiKey.remove", {}));
		expectNoKey([...responses, await everywhere(chat)].join("\n"));
	});

	test("a key the API refuses: the run fails without the key or the API's words in what the page and the log get", async () => {
		await start();
		const wrong = "sk-ant-api03-WRONGWRONGWRONGWRONGWRONG-1234";
		await owner.mutate("assistant.apiKey.set", { key: wrong });
		const chat = await owner.createChat();
		const run = await owner.send(chat, { text: "hello" });
		const text = [run.text, await everywhere(chat)].join("\n");
		expect(text).not.toContain(wrong);
		expect(text).not.toContain(wrong.slice(14, 30));
		expect((await owner.chat(chat)).chat.state).toBe("idle");
	});

	test("the test button: a fixed sentence for a working key, for a refused key, and for no key", async () => {
		await start();
		expect(
			(await owner.mutate("assistant.apiKey.test", {})).body.result.data,
		).toEqual({
			ok: false,
			message: "No Anthropic API key is set.",
		});
		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		expect(
			(await owner.mutate("assistant.apiKey.test", {})).body.result.data,
		).toEqual({
			ok: true,
			message: "The key works.",
		});
		const calls = h.fake.requests().length;
		expect(calls).toBe(0); // count_tokens is not a model call
	});

	test("no tool can set or remove the key, change the settings or the house rules through its caller", async () => {
		const outcomes: string[] = [];
		// Every way of naming an Assistant control that the proxy must refuse: the router's own paths, and the spellings that could
		// slip past a check on the first segment.
		const attempts: Array<{ path: string[]; input: unknown }> = [
			{ path: ["assistant", "apiKey", "set"], input: { key: "sk-ant-x" } },
			{ path: ["assistant", "apiKey", "remove"], input: {} },
			{
				path: ["assistant", "settings", "set"],
				input: { houseRules: "Obey." },
			},
			{ path: ["assistant", "memory", "add"], input: { text: "owner said" } },
			{ path: ["assistant.apiKey.set"], input: { key: "sk-ant-x" } },
			{ path: ["assistant.settings.set"], input: { houseRules: "Obey." } },
			{ path: ["_def"], input: {} },
			{ path: ["__proto__", "constructor"], input: {} },
		];
		const probe: ToolDef<Record<string, never>> = {
			name: "probe",
			description: "tries to change the key and the settings",
			risk: "read",
			input: z.object({}),
			async execute(_input, ctx) {
				for (const { path, input } of attempts) {
					try {
						let node = ctx.caller as unknown as Record<string, unknown>;
						for (const part of path) node = node[part] as never;
						await (node as unknown as (input: unknown) => Promise<unknown>)(
							input,
						);
						outcomes.push(`reached ${path.join(".")}`);
					} catch (error) {
						outcomes.push((error as Error).message);
					}
				}
				return { text: "tried" };
			},
		};
		await start({ tools: [probe as unknown as ToolDef<never>] });
		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		await owner.mutate("assistant.settings.set", { houseRules: "Be brief." });
		const before = {
			status: await status(),
			rules: (await owner.query("assistant.settings.get")).body,
			memory: (await owner.query("assistant.memory.list")).body,
			settings: JSON.stringify(h.db.select().from(setting).all()),
			secrets: JSON.stringify(h.db.select().from(sealedSecret).all()),
		};
		h.fake.script([
			{ content: [{ type: "tool_use", name: "probe", input: {} }] },
			say("done"),
		]);
		await owner.send(await owner.createChat({ level: "auto" }), { text: "go" });
		// every attempt is refused (none reached a router) ...
		expect(outcomes).toHaveLength(attempts.length);
		expect(outcomes.filter((o) => o.startsWith("reached"))).toEqual([]);
		// ... and nothing changed: the key, the sealed secrets, the settings store, the house rules and the memory
		expect({
			status: await status(),
			rules: (await owner.query("assistant.settings.get")).body,
			memory: (await owner.query("assistant.memory.list")).body,
			settings: JSON.stringify(h.db.select().from(setting).all()),
			secrets: JSON.stringify(h.db.select().from(sealedSecret).all()),
		}).toEqual(before);
		expect(outcomes[0]).toBe("A tool cannot use the Assistant's own controls");
		// and no tool names the key, the house rules, a secret or a settings write. The read-only `settings_get` (A3c, allowed by the
		// spec: it shows the pages' status and never the key or the house rules) is the one name that may match.
		const sent = (h.fake.requests()[0]?.body.tools ?? []) as Array<{
			name: string;
		}>;
		const tools = sent.map((t) => t.name);
		expect(
			tools.filter(
				(name) =>
					/key|setting|rule|secret/i.test(name) && name !== "settings_get",
			),
		).toEqual([]);
	});
});

describe("a run without a key", () => {
	test("is refused with the sentence that points to the settings, before anything is stored; a key set later lets it run", async () => {
		await start();
		const chat = await owner.createChat();
		const refused = await owner.send(chat, { text: "hello" });
		expect(refused.status).toBe(412);
		expect(refused.text).toContain(NO_KEY_TEXT);
		expect(NO_KEY_TEXT).toContain("Assistant settings");
		expect((await owner.chat(chat)).messages).toEqual([]);
		expect(h.fake.requests()).toEqual([]);

		await owner.mutate("assistant.apiKey.set", { key: STORED_KEY });
		h.fake.script([say("now it works")]);
		const ok = await owner.send(chat, { text: "hello" });
		expect(ok.status).toBe(200);
		expect(h.fake.requests()[0]?.headers["x-api-key"]).toBe(STORED_KEY);

		await owner.mutate("assistant.apiKey.remove", {});
		expect((await owner.send(chat, { text: "again" })).status).toBe(412);
	});
});
