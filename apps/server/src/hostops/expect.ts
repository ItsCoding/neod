import { type BoxId, HostPowerAction } from "@neo/shared";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { kept } from "./kept.js";

// Boxes the owner restarted or switched off: their absence is no fault. Kept in the database, as neod itself may be restarted while a
// box is away. It ends when the box answers from another start of its host.

const Expected = z.strictObject({
	action: HostPowerAction,
	at: z.number(),
	/** The start of the host it was asked in; null when it was not known. */
	bootId: z.string().nullable(),
	/** Its system disk asks for a password. Null: not known. */
	asksPassword: z.boolean().nullable(),
});
export type Expected = z.infer<typeof Expected>;

/** Still in the same start of the host after this long: it did not go down. */
const NEVER_WENT_MS = 5 * 60_000;
/** Without the id of the start before: an answer this long after the order is one of a new start. */
const GONE_MS = 60_000;

export class BoxExpectations {
	private readonly store;

	constructor(
		db: Db,
		private readonly clock: () => number,
	) {
		this.store = kept(
			db,
			clock,
			"ops.power.expect",
			z.record(z.string(), Expected),
		);
	}

	private all(): Record<string, Expected> {
		return this.store.get() ?? {};
	}

	list(): { box: BoxId; expected: Expected }[] {
		return Object.entries(this.all()).map(([box, expected]) => ({
			box: box as BoxId,
			expected,
		}));
	}

	get(box: string): Expected | null {
		return this.all()[box] ?? null;
	}

	set(box: BoxId, expected: Omit<Expected, "at">): void {
		this.store.set({
			...this.all(),
			[box]: { ...expected, at: this.clock() },
		});
	}

	clear(box: string): void {
		const { [box]: gone, ...rest } = this.all();
		if (gone) this.store.set(rest);
	}

	/** The box answered. `back`: from a new start of its host. `stayed`: it never went. Null: still waiting, or nothing was expected. */
	seen(box: BoxId, bootId: string | null): "back" | "stayed" | null {
		const expected = this.get(box);
		if (!expected) return null;
		const waited = this.clock() - expected.at;
		const isNew =
			expected.bootId !== null && bootId !== null
				? bootId !== expected.bootId
				: waited > GONE_MS;
		if (!isNew && waited < NEVER_WENT_MS) return null;
		this.clear(box);
		return isNew ? "back" : "stayed";
	}
}
