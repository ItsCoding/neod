import {
	AssistantSettings,
	AutonomyLevel,
	ChosenModel,
	storedModelName,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The Assistant's settings (spec 2.5, 2.8, 9): the one store. A single `setting` row, `assistant.settings`, JSON, holds the default
// model and level, the two cost warnings, the step limit and the house rules. A run reads it with `readAssistantSettings` (anything
// missing or no longer valid falls back to the defaults of `AssistantSettings`); the owner changes it through `settings.set` in
// tRPC (`settings-router.ts`). No Assistant tool reaches this file: it is not in any tool module's deps.

export const ASSISTANT_SETTINGS_KEY = "assistant.settings";

/** The bounds a change must keep to, on top of the shape of `AssistantSettings`. */
export const SETTINGS_LIMITS = {
	/** The house rules text (spec 9). */
	houseRulesChars: 8_000,
	/** A run may take at most this many steps before it ends (the default is 150). */
	maxSteps: 1_000,
	/** A warning threshold, in dollars. */
	usd: 1_000_000,
} as const;

/**
 * What the owner may change: any of the fields, nothing else. The merged result must still be a valid `AssistantSettings`, and the
 * thresholds are finite, positive amounts.
 */
export const AssistantSettingsChange = z
	.strictObject({
		defaultModel: ChosenModel,
		defaultLevel: AutonomyLevel,
		warnChatUsd: z.number().positive().max(SETTINGS_LIMITS.usd),
		warnMonthUsd: z.number().positive().max(SETTINGS_LIMITS.usd),
		maxSteps: z.number().int().min(1).max(SETTINGS_LIMITS.maxSteps),
		houseRules: z.string().max(SETTINGS_LIMITS.houseRulesChars),
	})
	.partial();
export type AssistantSettingsChange = z.infer<typeof AssistantSettingsChange>;

export function readAssistantSettings(db: Db): AssistantSettings {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, ASSISTANT_SETTINGS_KEY))
		.get();
	const stored = AssistantSettings.safeParse(row?.value ?? {});
	return stored.success ? stored.data : AssistantSettings.parse({});
}

/**
 * Applies a change to the stored settings and returns what is stored afterwards. The change is validated against
 * `AssistantSettingsChange`, the result against `AssistantSettings`; a refused change stores nothing.
 */
export function writeAssistantSettings(
	db: Db,
	change: AssistantSettingsChange,
	now: number,
): AssistantSettings {
	const checked = AssistantSettingsChange.parse(change);
	const next = AssistantSettings.parse({
		...readAssistantSettings(db),
		...checked,
	});
	const value = {
		...next,
		defaultModel: storedModelName(next.defaultModel),
	};
	db.insert(setting)
		.values({ key: ASSISTANT_SETTINGS_KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return next;
}
