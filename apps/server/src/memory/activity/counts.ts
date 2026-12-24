import type { MemoryCountRow, MemoryTimelineSettings } from "@neo/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryCount, memoryCountBatch, setting } from "../../db/schema.js";

// Token sums of folders answered No: per computer, hour and model, and nothing that could say which folder. Taken only
// while the owner's switch is on and tokens are collected from that computer.

const SETTING = "memory.countNo";
/** How long a delivery's id is kept, against counting it twice. */
const BATCH_MS = 30 * 24 * 60 * 60_000;

export interface Counts {
	/** The owner's switch, on until switched off. */
	enabled(): boolean;
	setEnabled(on: boolean): void;
	/** Whether this computer is to count. */
	counting(device: string): boolean;
	add(device: string, batch: string, hours: MemoryCountRow[]): void;
}

export function createCounts(deps: {
	db: Db;
	collect(): MemoryTimelineSettings["collect"];
	clock: () => number;
}): Counts {
	const { db, clock } = deps;

	const enabled = () =>
		db.select().from(setting).where(eq(setting.key, SETTING)).get()?.value !==
		false;

	return {
		enabled,
		setEnabled(on) {
			const kept = { value: on, updatedAt: clock() };
			db.insert(setting)
				.values({ key: SETTING, ...kept })
				.onConflictDoUpdate({ target: setting.key, set: kept })
				.run();
		},
		counting(device) {
			const { usage, usageOff } = deps.collect();
			return enabled() && usage && !usageOff.includes(device);
		},
		add(device, batch, hours) {
			const now = clock();
			db.transaction(() => {
				db.delete(memoryCountBatch)
					.where(
						and(
							eq(memoryCountBatch.deviceId, device),
							lt(memoryCountBatch.day, now - BATCH_MS),
						),
					)
					.run();
				const fresh = db
					.insert(memoryCountBatch)
					.values({ deviceId: device, batch, day: now })
					.onConflictDoNothing()
					.run().changes;
				if (fresh === 0) return;
				for (const { hour, model, ...tokens } of hours)
					db.insert(memoryCount)
						.values({
							deviceId: device,
							hour: Math.min(hour, now - (now % 3_600_000)),
							model,
							...tokens,
						})
						.onConflictDoUpdate({
							target: [
								memoryCount.deviceId,
								memoryCount.hour,
								memoryCount.model,
							],
							set: {
								input: sql`${memoryCount.input} + ${tokens.input}`,
								output: sql`${memoryCount.output} + ${tokens.output}`,
								cacheRead: sql`${memoryCount.cacheRead} + ${tokens.cacheRead}`,
								cacheWrite: sql`${memoryCount.cacheWrite} + ${tokens.cacheWrite}`,
							},
						})
						.run();
			});
		},
	};
}
