import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

/** One JSON value of the `setting` table. What is there and cannot be read counts as not there. */
export function kept<T>(
	db: Db,
	clock: () => number,
	key: string,
	shape: z.ZodType<T>,
) {
	return {
		get(): T | null {
			const row = db.select().from(setting).where(eq(setting.key, key)).get();
			const parsed = row ? shape.safeParse(row.value) : null;
			return parsed?.success ? parsed.data : null;
		},
		set(value: T): void {
			const updatedAt = clock();
			db.insert(setting)
				.values({ key, value, updatedAt })
				.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
				.run();
		},
		clear(): void {
			db.delete(setting).where(eq(setting.key, key)).run();
		},
	};
}
