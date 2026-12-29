import { setImmediate as breathe } from "node:timers/promises";
import { AuditRetention } from "@neo/shared";
import { sql } from "drizzle-orm";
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
	private timer: ReturnType<typeof setTimeout> | undefined;
	private going: Promise<number> | null = null;
	private stopped = false;

	constructor(private readonly d: AuditPruneDeps) {
		this.setting = kept(d.db, d.clock, "audit.retention", AuditRetention);
	}

	get(): AuditRetention {
		return this.setting.get() ?? DEFAULT_RETENTION;
	}
	set(retention: AuditRetention): void {
		this.setting.set(retention);
	}

	start(): void {
		this.plan(FIRST_MS);
	}
	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
	}
	private plan(ms: number): void {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			void this.prune()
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
		const last = sql`select max(${audit.id}) from ${audit} group by ${audit.action}`;
		let gone = 0;
		const drop = async (
			old: () => { where: ReturnType<typeof sql>; upTo: number },
		) => {
			for (;;) {
				if (this.stopped) return;
				const { where, upTo } = old();
				if (upTo <= 0) return;
				const { changes } = this.d.db.run(
					sql`delete from ${audit} where ${audit.id} in (select ${audit.id} from ${audit} where ${where} and ${audit.id} not in (${last}) order by ${audit.id} limit ${Math.min(batch, upTo)})`,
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
