import {
	DEFAULT_TERMINAL_SETTINGS,
	TerminalSettings,
	type TerminalSettingsPatch,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "terminal";

/** The stored settings over the defaults; anything stored that no longer validates falls back to the defaults. */
export function readTerminalSettings(db: Db): TerminalSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const stored = TerminalSettings.partial().safeParse(row?.value);
	return TerminalSettings.parse({
		...DEFAULT_TERMINAL_SETTINGS,
		...(stored.success ? stored.data : {}),
	});
}

/** Merges the patch into the stored settings; the result is validated as a whole. */
export function writeTerminalSettings(
	db: Db,
	patch: TerminalSettingsPatch,
	now: number,
): TerminalSettings {
	const next = TerminalSettings.parse({
		...readTerminalSettings(db),
		...patch,
	});
	db.insert(setting)
		.values({ key: KEY, value: next, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: next, updatedAt: now },
		})
		.run();
	return next;
}
