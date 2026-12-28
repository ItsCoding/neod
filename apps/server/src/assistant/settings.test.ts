import { AssistantSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	ASSISTANT_SETTINGS_KEY,
	AssistantSettingsChange,
	readAssistantSettings,
	SETTINGS_LIMITS,
	writeAssistantSettings,
} from "./settings.js";

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	return db;
}

const DEFAULTS = {
	defaultModel: "claude-sonnet-5-6",
	defaultLevel: "normal",
	warnChatUsd: 5,
	warnMonthUsd: 100,
	maxSteps: 150,
	houseRules: "",
};

describe("assistant settings", () => {
	test("nothing stored gives the defaults of the spec", () => {
		expect(readAssistantSettings(setup())).toEqual(DEFAULTS);
	});

	test("a change merges into what is stored and the rest stays", () => {
		const db = setup();
		writeAssistantSettings(
			db,
			{ warnChatUsd: 12.5, houseRules: "Be brief." },
			10,
		);
		const next = writeAssistantSettings(db, { maxSteps: 40 }, 20);
		expect(next).toEqual({
			...DEFAULTS,
			warnChatUsd: 12.5,
			houseRules: "Be brief.",
			maxSteps: 40,
		});
		expect(readAssistantSettings(db)).toEqual(next);
		// one store: one row
		expect(
			db
				.select()
				.from(setting)
				.all()
				.filter((row) => row.key.startsWith("assistant.")),
		).toEqual([
			{
				key: ASSISTANT_SETTINGS_KEY,
				// the model under the name an older neod knows
				value: { ...next, defaultModel: "claude-sonnet-5-5" },
				updatedAt: 20,
			},
		]);
	});

	test("every field can be changed to a valid value", () => {
		const db = setup();
		const all = {
			defaultModel: "claude-haiku-5-5",
			defaultLevel: "ask",
			warnChatUsd: 1,
			warnMonthUsd: 2,
			maxSteps: SETTINGS_LIMITS.maxSteps,
			houseRules: "x".repeat(SETTINGS_LIMITS.houseRulesChars),
		} as const;
		expect(writeAssistantSettings(db, all, 1)).toEqual(all);
		expect(AssistantSettings.parse(readAssistantSettings(db))).toEqual(all);
	});

	const bad: Array<[string, Record<string, unknown>]> = [
		["a negative chat threshold", { warnChatUsd: -1 }],
		["a zero chat threshold", { warnChatUsd: 0 }],
		["a negative month threshold", { warnMonthUsd: -100 }],
		["a threshold that is not a number", { warnMonthUsd: "100" }],
		[
			"a threshold that is not finite",
			{ warnChatUsd: Number.POSITIVE_INFINITY },
		],
		["a threshold above the bound", { warnMonthUsd: SETTINGS_LIMITS.usd + 1 }],
		["zero steps", { maxSteps: 0 }],
		["negative steps", { maxSteps: -5 }],
		["a fractional step limit", { maxSteps: 10.5 }],
		["steps above the bound", { maxSteps: SETTINGS_LIMITS.maxSteps + 1 }],
		[
			"house rules that are too long",
			{ houseRules: "x".repeat(SETTINGS_LIMITS.houseRulesChars + 1) },
		],
		["an unknown model", { defaultModel: "gpt-5" }],
		["an unknown level", { defaultLevel: "yolo" }],
		["a field that is not a setting", { apiKey: "sk-ant-x" }],
	];
	for (const [name, change] of bad) {
		test(`${name} is refused and nothing is stored`, () => {
			const db = setup();
			writeAssistantSettings(db, { warnChatUsd: 7 }, 1);
			expect(() => writeAssistantSettings(db, change as never, 2)).toThrow();
			expect(AssistantSettingsChange.safeParse(change).success).toBe(false);
			expect(readAssistantSettings(db)).toEqual({
				...DEFAULTS,
				warnChatUsd: 7,
			});
		});
	}

	test("a stored row that no longer validates reads as the defaults, and a write repairs it", () => {
		const db = setup();
		db.insert(setting)
			.values({
				key: ASSISTANT_SETTINGS_KEY,
				value: { warnChatUsd: -3, maxSteps: "many" },
				updatedAt: 1,
			})
			.run();
		expect(readAssistantSettings(db)).toEqual(DEFAULTS);
		writeAssistantSettings(db, { maxSteps: 20 }, 2);
		expect(readAssistantSettings(db)).toEqual({ ...DEFAULTS, maxSteps: 20 });
		expect(
			db
				.select()
				.from(setting)
				.where(eq(setting.key, ASSISTANT_SETTINGS_KEY))
				.get()?.updatedAt,
		).toBe(2);
	});
});
