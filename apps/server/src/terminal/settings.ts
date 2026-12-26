import {
	DEFAULT_TERMINAL_SETTINGS,
	MAX_QUICK_STARTS,
	NeoError,
	type QuickStart,
	type RenameQuickStartInput,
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

/** Reads, changes and writes in one transaction; the result is validated as a whole. */
function change(
	db: Db,
	now: number,
	to: (current: TerminalSettings) => TerminalSettings,
): TerminalSettings {
	return db.transaction(
		() => {
			const next = TerminalSettings.parse(to(readTerminalSettings(db)));
			db.insert(setting)
				.values({ key: KEY, value: next, updatedAt: now })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value: next, updatedAt: now },
				})
				.run();
			return next;
		},
		{ behavior: "immediate" },
	);
}

/** Merges the patch into the stored settings. */
export function writeTerminalSettings(
	db: Db,
	patch: TerminalSettingsPatch,
	now: number,
): TerminalSettings {
	return change(db, now, (current) => ({ ...current, ...patch }));
}

/** One change of the quick starts, by id. */
export type QuickStartChange =
	{ add: QuickStart } | { rename: RenameQuickStartInput } | { remove: string };

function changed(list: QuickStart[], what: QuickStartChange): QuickStart[] {
	if ("remove" in what) return list.filter((q) => q.id !== what.remove);
	if ("rename" in what) {
		const { id, name } = what.rename;
		if (!list.some((q) => q.id === id))
			throw new NeoError(
				"NOT_FOUND",
				"That quick start is not there any more.",
			);
		return list.map((q) => (q.id === id ? { ...q, name } : q));
	}
	if (list.some((q) => q.id === what.add.id))
		throw new NeoError("CONFLICT", "That quick start is saved already.");
	if (list.length >= MAX_QUICK_STARTS)
		throw new NeoError(
			"CONFLICT",
			`There are ${MAX_QUICK_STARTS} quick starts, the most there can be. Remove one first.`,
		);
	return [...list, what.add];
}

/** Changes the one quick start named; the others are what is stored now, not what a page last saw. */
export function changeQuickStarts(
	db: Db,
	what: QuickStartChange,
	now: number,
): TerminalSettings {
	return change(db, now, (current) => ({
		...current,
		templates: changed(current.templates, what),
	}));
}
