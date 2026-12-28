import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { assistantChat, setting } from "../db/schema.js";
import {
	readDrawSettings,
	writeDrawSettings,
} from "../memory/draw/settings.js";
import {
	readPageSettings,
	writePageSettings,
} from "../memory/pages/settings.js";
import {
	ASSISTANT_SETTINGS_KEY,
	readAssistantSettings,
	writeAssistantSettings,
} from "./settings.js";
import { createStore } from "./store.js";
import { costMicros } from "./usage.js";

// What is on disk keeps the names an older neod knows: after going back it reads the settings and the chats again.

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const store = createStore(db, () => 10);
	const onDisk = (key: string) =>
		db.select().from(setting).where(eq(setting.key, key)).get()?.value as
			| Record<string, unknown>
			| undefined;
	const put = (key: string, value: unknown) =>
		db.insert(setting).values({ key, value, updatedAt: 1 }).run();
	const storedChatModel = (id: string) =>
		db.select().from(assistantChat).where(eq(assistantChat.id, id)).get()
			?.model;
	return { db, store, onDisk, put, storedChatModel };
}

const PAIRS = [
	["claude-sonnet-5-5", "claude-sonnet-5-6"],
	["claude-opus-5-5", "claude-opus-5-6"],
] as const;

describe.each(PAIRS)("a stored %s", (older, current) => {
	test("is the Assistant's default model %s, and is stored under the older name again", () => {
		const { db, put, onDisk } = setup();
		put(ASSISTANT_SETTINGS_KEY, { defaultModel: older, houseRules: "brief" });
		expect(readAssistantSettings(db)).toMatchObject({
			defaultModel: current,
			houseRules: "brief",
		});
		writeAssistantSettings(db, { houseRules: "shorter" }, 2);
		expect(onDisk(ASSISTANT_SETTINGS_KEY)?.defaultModel).toBe(older);
		writeAssistantSettings(db, { defaultModel: current }, 3);
		expect(onDisk(ASSISTANT_SETTINGS_KEY)?.defaultModel).toBe(older);
		expect(readAssistantSettings(db).defaultModel).toBe(current);
	});

	test("is the model of its chat, and a new choice is stored under the older name", () => {
		const { store, storedChatModel } = setup();
		const made = store.createChat({ model: current, level: "normal" });
		expect(made.model).toBe(current);
		expect(storedChatModel(made.id)).toBe(older);
		expect(store.getChat(made.id)?.model).toBe(current);
		expect(store.listChats()[0]?.model).toBe(current);
		store.setModel(made.id, "claude-haiku-5-5");
		expect(store.getChat(made.id)?.model).toBe("claude-haiku-5-5");
		store.setModel(made.id, current);
		expect(storedChatModel(made.id)).toBe(older);
	});
});

test.each(PAIRS)("%s costs what %s costs", (older, current) => {
	const usage = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
		cacheWriteTokens: 1_000_000,
		cacheReadTokens: 1_000_000,
	};
	expect(costMicros(current, usage)).toBe(costMicros(older, usage));
});

describe("Memory's stored models", () => {
	test("the model that draws facts", () => {
		const { db, put, onDisk } = setup();
		put("memory.draw", {
			v: 1,
			on: true,
			model: "claude-opus-5-5",
			limitUsd: 5,
			since: 7,
			older: [],
		});
		const read = readDrawSettings(db);
		expect(read).toMatchObject({ on: true, model: "claude-opus-5-6" });
		writeDrawSettings(
			db,
			{ on: true, model: read.model, limitUsd: 6, chats: read.chats },
			9,
		);
		expect(onDisk("memory.draw")).toMatchObject({
			model: "claude-opus-5-5",
			limitUsd: 6,
			since: 7,
		});
	});

	test("the model that writes pages", () => {
		const { db, onDisk } = setup();
		writePageSettings(
			db,
			{ ...readPageSettings(db), on: true, model: "claude-sonnet-5-6" },
			1,
		);
		expect(onDisk("memory.pages")?.model).toBe("claude-sonnet-5-5");
		expect(readPageSettings(db)).toMatchObject({
			on: true,
			model: "claude-sonnet-5-6",
		});
	});
});
