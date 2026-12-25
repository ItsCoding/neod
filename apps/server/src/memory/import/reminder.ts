import type { AttentionItem, MemoryChatReminder } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// "Remind me every month": off at first. While it is on, a line under Attention says so once a month has passed since it
// was switched on, said done, or web chats were imported. neod asks no service and sends nothing for it.

const KEY = "memory.chatReminder";
export const REMIND_AFTER_MS = 30 * 24 * 3_600_000;

const Stored = z.strictObject({
	on: z.boolean(),
	/** When it was switched on or last said done. */
	since: z.number().int().nonnegative(),
});

export interface ChatReminder {
	status(): MemoryChatReminder;
	set(on: boolean): void;
	/** "Not this month": the next reminder is a month from now. */
	done(): void;
	attention(): AttentionItem[];
}

export function createChatReminder(deps: {
	db: Db;
	clock: () => number;
	/** When web chats were last imported; undefined: never. */
	lastImportAt: () => number | undefined;
}): ChatReminder {
	const { db, clock } = deps;
	const read = () =>
		Stored.safeParse(
			db.select().from(setting).where(eq(setting.key, KEY)).get()?.value,
		).data ?? { on: false, since: 0 };
	const write = (value: z.infer<typeof Stored>) =>
		db
			.insert(setting)
			.values({ key: KEY, value, updatedAt: clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: clock() },
			})
			.run();

	const status = () => {
		const { on, since } = read();
		const last = Math.max(since, deps.lastImportAt() ?? 0);
		return { on, due: on && clock() - last >= REMIND_AFTER_MS };
	};
	return {
		status,
		set: (on) => write({ on, since: clock() }),
		done: () => write({ on: read().on, since: clock() }),
		attention: () =>
			status().due
				? [
						{
							id: "memory-chat-reminder",
							level: "warn",
							title: "Time to import your web chats again",
							detail:
								"Ask ChatGPT or claude.ai for a new export, then choose the ZIP file under Memory, Import.",
							href: "/memory/import",
						},
					]
				: [],
	};
}
