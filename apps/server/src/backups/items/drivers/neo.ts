import {
	type ItemConfig,
	NEO_ITEM_ID,
	NeoError,
	NeoItemConfig,
	type RestorePointView,
	type RestoreRequest,
} from "@neo/shared";
import { z } from "zod";
import type { DriverItem, ItemKindDriver } from "../kinds.js";
import type { RunLedger } from "../runs.js";
import { type ItemStore, ownScheduleOf } from "../store.js";

// neo itself as a backup item. The row (`neo`, seeded by migration 0063) carries the switch and the schedule. What a backup of neo
// holds, how it is made and how it is restored is milestone B2's: it attaches its hooks here. Until then a backup of neo cannot
// run (the scheduler skips it, `start` says so) and neo shows as never backed up.

const NeoConfig = NeoItemConfig.extend({ kind: z.literal("neo") });

export interface NeoBackupHooks {
	start(trigger: "scheduled" | "manual"): Promise<{ jobId: string }>;
	points(): Promise<RestorePointView[]>;
	restore(req: RestoreRequest): Promise<{ jobId: string }>;
	deletePoint(pointId: string): Promise<void>;
	verify(pointId?: string): Promise<{ jobId: string }>;
}

export class NeoDriver implements ItemKindDriver {
	readonly kind = "neo" as const;
	readonly config = NeoConfig as unknown as z.ZodType<ItemConfig>;
	private hooks: NeoBackupHooks | null = null;

	constructor(
		private readonly store: ItemStore,
		private readonly ledger: RunLedger,
	) {}

	/** B2 hands over the real backup of neo; returns the function that takes it away again. */
	attach(hooks: NeoBackupHooks): () => void {
		this.hooks = hooks;
		return () => {
			if (this.hooks === hooks) this.hooks = null;
		};
	}

	private need(): NeoBackupHooks {
		if (!this.hooks)
			throw new NeoError(
				"UNAVAILABLE",
				"A backup of neod itself is not available on this host yet",
			);
		return this.hooks;
	}

	list(): DriverItem[] {
		const row = this.store.get(NEO_ITEM_ID);
		if (!row) return [];
		return [
			{
				id: NEO_ITEM_ID,
				name: "neo",
				group: "neo",
				enabled: row.enabled,
				own: ownScheduleOf(row),
				savedAt: row.updatedAt,
				links: {},
			},
		];
	}

	runs(query: Parameters<ItemKindDriver["runs"]>[0]) {
		return this.ledger.list(query, [NEO_ITEM_ID]);
	}

	async points() {
		return this.hooks ? this.hooks.points() : [];
	}

	canRun(): boolean {
		return this.hooks !== null;
	}

	async start(_itemId: string, trigger: "scheduled" | "manual") {
		return this.need().start(trigger);
	}

	startFailed(itemId: string, error: unknown): void {
		this.ledger.record({
			itemId,
			kind: "backup",
			trigger: "scheduled",
			result: "failed",
			error:
				error instanceof Error ? error.message : "The backup could not start",
		});
	}

	async restore(req: RestoreRequest) {
		return this.need().restore(req);
	}

	async deletePoint(_itemId: string, pointId: string) {
		return this.need().deletePoint(pointId);
	}

	async verify(_itemId: string, pointId?: string) {
		return this.need().verify(pointId);
	}

	async getConfig(): Promise<ItemConfig> {
		return { kind: "neo" };
	}

	async setConfig(_itemId: string, config: ItemConfig): Promise<void> {
		if (config.kind !== "neo")
			throw new NeoError("INVALID", "That is not the configuration of neod");
	}
}
