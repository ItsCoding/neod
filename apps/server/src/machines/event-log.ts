import type { MachineLogLine } from "@neo/shared";
import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { machineEvent } from "../db/schema.js";

/** The newest rows kept per machine. */
export const KEEP_PER_MACHINE = 2000;
const MAX_MESSAGE = 300;

/** One line of text: no control characters, not longer than the Logs tab shows well. */
function clean(message: string): string {
	const flat = message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
	return flat.length > MAX_MESSAGE
		? `${flat.slice(0, MAX_MESSAGE - 1)}…`
		: flat;
}

/**
 * What the Logs tab shows for a machine (source "events"): lifecycle lines, neo's own actions, the guest agent.
 * Keyed by the machine's uuid, so a rename keeps the history; the newest 2000 lines per machine are kept.
 */
export class MachineEventLog {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	add(
		uuid: string,
		level: MachineLogLine["level"],
		source: Exclude<MachineLogLine["source"], "qemu">,
		message: string,
	): void {
		this.db
			.insert(machineEvent)
			.values({
				uuid,
				ts: this.clock(),
				level,
				source,
				message: clean(message),
			})
			.run();
		// Rows are numbered in the order they were written: everything older than the newest 2000 goes.
		this.db
			.delete(machineEvent)
			.where(
				sql`${machineEvent.uuid} = ${uuid} and ${machineEvent.id} <= coalesce((select id from machine_event where uuid = ${uuid} order by id desc limit 1 offset ${KEEP_PER_MACHINE}), 0)`,
			)
			.run();
	}

	/** The newest `lines` lines, oldest first. */
	list(uuid: string, lines: number): MachineLogLine[] {
		const rows = this.db
			.select()
			.from(machineEvent)
			.where(eq(machineEvent.uuid, uuid))
			.orderBy(desc(machineEvent.id))
			.limit(Math.max(0, Math.min(lines, KEEP_PER_MACHINE)))
			.all();
		return rows.reverse().map((r) => ({
			at: r.ts,
			level: r.level,
			source: r.source,
			message: r.message,
		}));
	}

	/** A machine that is gone takes its lines with it. */
	forget(uuid: string): void {
		this.db.delete(machineEvent).where(eq(machineEvent.uuid, uuid)).run();
	}
}
