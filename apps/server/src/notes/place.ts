// Which Notes this is. A browser keeps text that did not reach the server; another neod at the same address (a new
// install, another owner) must neither get it nor show it. Kind of the stored thing: neod's own.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "notes.place";

export function notesPlace(db: Db, now: number): string {
	const read = () =>
		db.select().from(setting).where(eq(setting.key, KEY)).get()?.value;
	const there = read();
	if (typeof there === "string") return there;
	db.insert(setting)
		.values({ key: KEY, value: randomUUID(), updatedAt: now })
		.onConflictDoNothing()
		.run();
	return read() as string;
}
