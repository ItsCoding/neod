import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "machines.freed_memory_left";

const Reasons = z.record(z.string(), z.string());

/** Why neod left the definition of a machine as it is (freed memory), by its UUID. Kept, so that it is said once, not at every start. */
export class FreedMemoryNotes {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	get(id: string): string | null {
		return this.all()[id] ?? null;
	}

	/** True when this reason is new for the machine. */
	put(id: string, reason: string): boolean {
		const all = this.all();
		if (all[id] === reason) return false;
		this.write({ ...all, [id]: reason });
		return true;
	}

	/** Only the machines `keep` names stay. */
	keep(keep: (id: string) => boolean): void {
		const all = Object.entries(this.all());
		const left = all.filter(([id]) => keep(id));
		if (left.length < all.length) this.write(Object.fromEntries(left));
	}

	private all(): Record<string, string> {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const parsed = Reasons.safeParse(row?.value);
		return parsed.success ? parsed.data : {};
	}

	private write(value: Record<string, string>): void {
		const updatedAt = this.clock();
		this.db
			.insert(setting)
			.values({ key: KEY, value, updatedAt })
			.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
			.run();
	}
}
