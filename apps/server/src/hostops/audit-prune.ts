import { setImmediate as breathe } from "node:timers/promises";
import { type AuditKept, AuditRetention } from "@neo/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { writeAudit } from "../auth/audit.js";
import { hostZone, nextPlanned } from "../backups/time.js";
import type { Db } from "../db/open.js";
import { audit } from "../db/schema.js";
import { kept } from "./kept.js";

// How long the list of who did what is kept. Once a day the rows that are older than the owner wants go, and the oldest ones past half a
// million. The newest row of each action always stays: other parts of neod look up when something was done last.

const DAY_MS = 86_400_000;
export const AUDIT_ROWS_MAX = 500_000;
const BATCH = 5000;
const AT = "03:40";
/** After the start: a server that is off at night has its turn too. */
const FIRST_MS = 5 * 60_000;
export const DEFAULT_RETENTION: AuditRetention = { days: 365 };
/** Releases before this one kept everything: so long the owner can choose to keep more before the first entry goes. */
const NOTICE_MS = 7 * DAY_MS;
/** The newest row of each action. */
const LAST = sql`select max(${audit.id}) from ${audit} group by ${audit.action}`;

export interface AuditPruneDeps {
	db: Db;
	clock: () => number;
	onError(what: string, error: unknown): void;
	maxRows?: number;
	batch?: number;
	zone?: () => string;
}

export class AuditPruner {
	private readonly setting;
	/** When the first clean-up may be. */
	private readonly first;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private going: Promise<number> | null = null;
	private stopped = false;

	constructor(private readonly d: AuditPruneDeps) {
		this.setting = kept(d.db, d.clock, "audit.retention", AuditRetention);
		this.first = kept(d.db, d.clock, "audit.prune-from", z.number().int());
	}

	get(): AuditRetention {
		return this.setting.get() ?? DEFAULT_RETENTION;
	}
	set(retention: AuditRetention): void {
		// who chooses less has been asked, and has said yes to it
		if (retention.days < this.get().days) this.first.set(this.d.clock());
		this.setting.set(retention);
	}
	/** With what goes at the first clean-up while that is still ahead, so that the owner can choose longer before it. */
	state(): AuditKept {
		const { days } = this.get();
		const from = this.first.get();
		if (from === null || from <= this.d.clock())
			return { days, from: null, due: 0 };
		const cutoff = from - days * DAY_MS;
		const due = this.d.db
			.select({ n: sql<number>`count(*)` })
			.from(audit)
			.where(sql`${audit.ts} < ${cutoff} and ${audit.id} not in (${LAST})`)
			.get();
		return { days, from, due: due?.n ?? 0 };
	}

	start(): void {
		if (this.first.get() === null) this.first.set(this.d.clock() + NOTICE_MS);
		this.plan(FIRST_MS);
	}
	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
	}
	private plan(ms: number): void {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			void this.turn()
				.catch((error) =>
					this.d.onError("old audit entries could not be removed", error),
				)
				.finally(() => {
					const now = this.d.clock();
					const next = nextPlanned(now, AT, [], (this.d.zone ?? hostZone)());
					this.plan(Math.max(60_000, (next ?? now + DAY_MS) - now));
				});
		}, ms);
		this.timer.unref?.();
	}

	private async turn(): Promise<number> {
		return this.d.clock() < (this.first.get() ?? 0) ? 0 : await this.prune();
	}

	/** How many rows went. In small steps, so that nobody waits for it. */
	prune(): Promise<number> {
		this.going ??= this.run().finally(() => {
			this.going = null;
		});
		return this.going;
	}

	private async run(): Promise<number> {
		const batch = this.d.batch ?? BATCH;
		const max = this.d.maxRows ?? AUDIT_ROWS_MAX;
		const cutoff = this.d.clock() - this.get().days * DAY_MS;
		let gone = 0;
		const drop = async (
			old: () => { where: ReturnType<typeof sql>; upTo: number },
		) => {
			for (;;) {
				if (this.stopped) return;
				const { where, upTo } = old();
				if (upTo <= 0) return;
				const { changes } = this.d.db.run(
					sql`delete from ${audit} where ${audit.id} in (select ${audit.id} from ${audit} where ${where} and ${audit.id} not in (${LAST}) order by ${audit.id} limit ${Math.min(batch, upTo)})`,
				);
				gone += changes;
				if (changes === 0) return;
				await breathe();
			}
		};
		await drop(() => ({ where: sql`${audit.ts} < ${cutoff}`, upTo: batch }));
		await drop(() => {
			const rows =
				this.d.db.select({ n: sql<number>`count(*)` }).from(audit).get()?.n ??
				0;
			return { where: sql`1`, upTo: rows - max };
		});
		if (gone > 0)
			writeAudit(this.d.db, this.d.clock(), {
				action: "audit.pruned",
				detail: { rows: gone },
			});
		return gone;
	}
}
