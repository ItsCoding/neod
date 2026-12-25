import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The owner's "VS Code" switch of each saved server, one settings row (as `claude.servers`). Read by the switch itself
// (`vscode/servers.ts`) and by the key lines (`keys.ts`): while it is on, neod's line also allows port forwarding.

const KEY = "vscode.servers";

/**
 * `shared`: what neod would install was on the server when it was switched on (this computer, a machine or another neod uses
 * the account): switching off leaves it. `left`: off, and something of neod's may still be there.
 */
const Entry = z.object({
	on: z.boolean(),
	shared: z.boolean().optional(),
	left: z.boolean().optional(),
});
export type VsCodeSwitch = z.infer<typeof Entry>;
const Entries = z.record(z.string(), Entry);

export class VsCodeSwitches {
	readonly #db: Db;
	readonly #clock: () => number;

	constructor(db: Db, clock: () => number) {
		this.#db = db;
		this.#clock = clock;
	}

	#read(): Record<string, VsCodeSwitch> {
		const row = this.#db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const stored = Entries.safeParse(row?.value);
		return stored.success ? stored.data : {};
	}

	get(id: string): VsCodeSwitch | undefined {
		return this.#read()[id];
	}

	on(id: string): boolean {
		return this.#read()[id]?.on === true;
	}

	/** `undefined`: nothing to remember of this server any more. */
	set(id: string, entry: VsCodeSwitch | undefined): void {
		const next = this.#read();
		if (entry) next[id] = entry;
		else delete next[id];
		const updatedAt = this.#clock();
		this.#db
			.insert(setting)
			.values({ key: KEY, value: next, updatedAt })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: next, updatedAt },
			})
			.run();
	}
}
