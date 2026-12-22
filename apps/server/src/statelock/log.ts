import { readFile } from "node:fs/promises";
import {
	type AttentionItem,
	type StateLockStatus,
	UNLOCK_LOG_RETENTION_DAYS,
	type UnlockAttemptView,
	UnlockResult,
} from "@neo/shared";
import { and, desc, eq, gt, lt, max, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting, unlockAttempt } from "../db/schema.js";
import { UNLOCK_ATTEMPTS_FILE } from "./config.js";

// The unlock log (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 3): the open service appends one JSON line per
// attempt to /run/neo-unlock/attempts (tmpfs, root:neo-unlock 0640; neo is in the group neo-unlock), neo copies the new lines
// into the table `unlock_attempts` when it starts and now and then, and shows them in Settings. A password is never in a line.

const DAY_MS = 86_400_000;
const ACK_KEY = "statelock.failures.ackedAt";
const HREF = "/settings/security";
/** An attempts file longer than this is not read (the open service stops writing at 1 MiB). */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const Line = z.object({
	at: z.string().refine((s) => Number.isFinite(Date.parse(s))),
	source: z.string().regex(/^[A-Za-z0-9:._%-]{1,64}$/),
	result: UnlockResult,
});

export interface UnlockLogOptions {
	db: Db;
	/**
	 * Whether this host is encrypted: the state lock is configured, or preboot encryption is (`isEncryptedHost`, also true for a broken
	 * config file). Everything is a no-op (and Home shows nothing) when it is not. The consumers that treat a locked host differently
	 * (reboot waits for the password, no plain NAS export, ...) read this one flag.
	 */
	configured: boolean | (() => boolean);
	/**
	 * Preboot hosts: the attempts file of the unlock environment (`/run/neo-preboot/attempts`) belongs to root and its folder is 0700, so
	 * neo reads it through the helper (`preboot.attempts`). Same line format as the bind lock's file. Absent: not read.
	 */
	readPrebootAttempts?: () => Promise<string | null>;
	/**
	 * The conversion's phase 1 asked for the lock page's certificate before the lock is configured (UNLOCK_CERT_PREPARE_MARKER).
	 * Only the certificate copy follows from it: `configured` stays false.
	 */
	certificatePrepared?: boolean;
	now: () => number;
	/** The attempts file; tests give their own. */
	attemptsPath?: string;
	/** Reads it (null when it does not exist); tests replace it. */
	readAttempts?: (path: string) => Promise<string | null>;
}

const defaultRead = async (path: string): Promise<string | null> => {
	try {
		const text = await readFile(path, "utf8");
		return text.length > MAX_FILE_BYTES ? text.slice(-MAX_FILE_BYTES) : text;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
};

export class UnlockLog {
	constructor(private readonly o: UnlockLogOptions) {}

	/** Asked every time: a host that gets its preboot.conf while neod runs is encrypted from then on, without a restart. */
	get configured(): boolean {
		return typeof this.o.configured === "function"
			? this.o.configured()
			: this.o.configured;
	}

	/** True when neo should get the lock page's certificate: the lock is configured, or phase 1 of the conversion asked for it. */
	get wantsUnlockCertificate(): boolean {
		return this.configured || this.o.certificatePrepared === true;
	}

	/**
	 * Copies the lines of the attempts file that are not in the table yet. A line that is already there (same time, source and
	 * result) is skipped, a line that does not parse is skipped. Returns how many rows were added.
	 */
	async importAttempts(): Promise<number> {
		if (!this.configured) return 0;
		const texts: string[] = [];
		const lock = await (this.o.readAttempts ?? defaultRead)(
			this.o.attemptsPath ?? UNLOCK_ATTEMPTS_FILE,
		);
		if (lock !== null) texts.push(lock);
		if (this.o.readPrebootAttempts) {
			// A helper that does not answer must not stop the bind lock's file from being read: that failure is only this source's.
			const pre = await this.o.readPrebootAttempts().catch(() => null);
			if (pre !== null) texts.push(pre);
		}
		if (texts.length === 0) return 0;
		let added = 0;
		this.o.db.transaction((tx) => {
			for (const raw of texts.flatMap((t) => t.split("\n"))) {
				if (raw.trim() === "") continue;
				let json: unknown;
				try {
					json = JSON.parse(raw);
				} catch {
					continue;
				}
				const line = Line.safeParse(json);
				if (!line.success) continue;
				const r = tx
					.insert(unlockAttempt)
					.values({
						at: Date.parse(line.data.at),
						source: line.data.source,
						result: line.data.result,
					})
					.onConflictDoNothing()
					.run();
				added += r.changes;
			}
		});
		this.prune();
		return added;
	}

	/** Deletes rows older than 365 days. */
	prune(): void {
		const cutoff = this.o.now() - UNLOCK_LOG_RETENTION_DAYS * DAY_MS;
		this.o.db.delete(unlockAttempt).where(lt(unlockAttempt.at, cutoff)).run();
	}

	private ackedAt(): number {
		const row = this.o.db
			.select()
			.from(setting)
			.where(eq(setting.key, ACK_KEY))
			.get();
		return typeof row?.value === "number" ? row.value : 0;
	}

	status(): StateLockStatus {
		if (!this.configured)
			return { configured: false, lastUnlock: null, failedSinceLast: 0 };
		const last = this.o.db
			.select()
			.from(unlockAttempt)
			.where(eq(unlockAttempt.result, "opened"))
			.orderBy(desc(unlockAttempt.at), desc(unlockAttempt.id))
			.limit(1)
			.get();
		// The tries that matter came before the latest unlock: at a real boot the order is wrong, wrong, opened, and once the volume
		// is open the opener answers `already-open` and logs no `wrong` any more. So they are counted back to the unlock before the
		// latest one (or the beginning of the log), not to the latest one.
		const previous = this.o.db
			.select()
			.from(unlockAttempt)
			.where(eq(unlockAttempt.result, "opened"))
			.orderBy(desc(unlockAttempt.at), desc(unlockAttempt.id))
			.limit(1)
			.offset(1)
			.get();
		const since = Math.max(previous?.at ?? 0, this.ackedAt());
		const failed = this.o.db
			.select({ n: sql<number>`count(*)` })
			.from(unlockAttempt)
			.where(
				and(eq(unlockAttempt.result, "wrong"), gt(unlockAttempt.at, since)),
			)
			.get();
		return {
			configured: true,
			lastUnlock: last ? { at: last.at, source: last.source } : null,
			failedSinceLast: failed?.n ?? 0,
		};
	}

	/** Newest first; `before` is the id of the last row of the page before. */
	attempts(input: { limit: number; before?: number }): UnlockAttemptView[] {
		if (!this.configured) return [];
		const rows = this.o.db
			.select()
			.from(unlockAttempt)
			.where(
				input.before === undefined
					? undefined
					: // newest first by (at, id): ids grow with time except for a late import, so the page cursor is the id
						lt(unlockAttempt.id, input.before),
			)
			.orderBy(desc(unlockAttempt.id))
			.limit(input.limit)
			.all();
		return rows.map((r) => ({
			id: r.id,
			at: r.at,
			source: r.source,
			result: UnlockResult.catch("error").parse(r.result),
		}));
	}

	/** Home's item: wrong passwords that came before the last unlock, back to the unlock before it (or since the owner dismissed the notice). None when there are none. */
	attention(): AttentionItem[] {
		const { failedSinceLast: n } = this.status();
		if (!this.configured || n === 0) return [];
		return [
			{
				id: "unlock-failed-tries",
				level: "warn",
				title: `${n} failed unlock ${n === 1 ? "try" : "tries"} before the last unlock`,
				detail:
					"Someone entered a wrong password on the lock page or over SSH. The unlock log in Settings shows when and from where.",
				href: HREF,
			},
		];
	}

	/** The owner has seen the failed tries: the notice goes until there is a newer one. */
	dismissFailures(): void {
		const now = this.o.now();
		// "Newer than now" must stay countable: use the newest row's time when it is later (a late import of a future-stamped line).
		const newest = this.o.db
			.select({ at: max(unlockAttempt.at) })
			.from(unlockAttempt)
			.get();
		const value = Math.max(now, newest?.at ?? 0);
		this.o.db
			.insert(setting)
			.values({ key: ACK_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}
}
