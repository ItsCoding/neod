import { randomUUID } from "node:crypto";
import {
	NOTIFICATION_EVENTS,
	NOTIFICATION_OFF_AT_FIRST,
	NOTIFY_APPROVAL_KEY_PREFIX,
	NOTIFY_CLAUDE_KEY_PREFIX,
	NOTIFY_DROP_KEY_PREFIX,
	NOTIFY_NOTES_KEY_PREFIX,
	NOTIFY_SIGNIN_KEY_PREFIX,
	type NotificationChannel,
	type NotificationEvent,
	type NotificationEventSwitches,
	type NotificationLogEntry,
	type NotificationResult,
} from "@neo/shared";
import {
	and,
	count,
	desc,
	eq,
	getTableColumns,
	gte,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	ne,
	notLike,
	or,
	sql,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	loginDevice,
	notificationLog,
	notificationState,
	pushSubscription,
	setting,
} from "../db/schema.js";

// Everything the notifications keep: the SMTP settings (without the password, which is a sealed secret), the event switches, the
// push devices, the log and the conditions that are on. Plain rows; nothing here is secret except a device's push keys, which are
// the browser's public key and an auth secret that only works together with neo's sealed VAPID key.

export interface SmtpStored {
	host: string;
	port: number;
	security: "starttls" | "tls" | "none";
	user: string;
	from: string;
	to: string[];
}

export interface DeviceRow {
	id: string;
	endpoint: string;
	p256dh: string;
	auth: string;
	name: string;
	createdAt: number;
	lastOkAt: number | null;
	lastError: string | null;
}

/** The log keeps this many rows; the page shows 200. */
const LOG_KEEP = 1000;

export class NotifyStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	// ---- settings ----

	private read(key: string): unknown {
		return this.db.select().from(setting).where(eq(setting.key, key)).get()
			?.value;
	}

	private write(key: string, value: unknown): void {
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	smtp(): SmtpStored | null {
		const v = this.read("notify.smtp");
		return v && typeof v === "object" ? (v as SmtpStored) : null;
	}

	setSmtp(value: SmtpStored): void {
		this.write("notify.smtp", value);
	}

	/** Every event, on unless the owner switched it off. */
	events(): NotificationEventSwitches {
		const stored = (this.read("notify.events") ?? {}) as Record<
			string,
			unknown
		>;
		return Object.fromEntries(
			NOTIFICATION_EVENTS.map((e) => [
				e,
				NOTIFICATION_OFF_AT_FIRST.includes(e)
					? stored[e] === true
					: stored[e] !== false,
			]),
		) as NotificationEventSwitches;
	}

	setEvent(event: NotificationEvent, enabled: boolean): void {
		this.write("notify.events", { ...this.events(), [event]: enabled });
	}

	// ---- devices ----

	devices(): DeviceRow[] {
		return this.db
			.select()
			.from(pushSubscription)
			.orderBy(pushSubscription.createdAt)
			.all();
	}

	/** The subscriptions an approved, not revoked device turned on or claimed. */
	approvedDevices(): DeviceRow[] {
		return this.db
			.select(getTableColumns(pushSubscription))
			.from(pushSubscription)
			.innerJoin(loginDevice, eq(loginDevice.id, pushSubscription.deviceId))
			.where(isNull(loginDevice.revokedAt))
			.orderBy(pushSubscription.createdAt)
			.all();
	}

	/**
	 * Who gets the ordinary messages: every subscription but one of a device that is revoked or gone (a restored database
	 * signs every device out and keeps its subscriptions). One from before subscriptions had a device still gets them.
	 */
	deliverable(): DeviceRow[] {
		return this.db
			.select(getTableColumns(pushSubscription))
			.from(pushSubscription)
			.leftJoin(loginDevice, eq(loginDevice.id, pushSubscription.deviceId))
			.where(
				or(
					isNull(pushSubscription.deviceId),
					and(isNotNull(loginDevice.id), isNull(loginDevice.revokedAt)),
				),
			)
			.orderBy(pushSubscription.createdAt)
			.all();
	}

	device(id: string): DeviceRow | null {
		return (
			this.db
				.select()
				.from(pushSubscription)
				.where(eq(pushSubscription.id, id))
				.get() ?? null
		);
	}

	deviceByEndpoint(endpoint: string): DeviceRow | null {
		return (
			this.db
				.select()
				.from(pushSubscription)
				.where(eq(pushSubscription.endpoint, endpoint))
				.get() ?? null
		);
	}

	/** Says which approved device a subscription belongs to. */
	bindDevice(id: string, deviceId: string): void {
		this.db
			.update(pushSubscription)
			.set({ deviceId })
			.where(eq(pushSubscription.id, id))
			.run();
	}

	/** Adds a device, or updates the one that has this endpoint (the browser subscribed again). */
	upsertDevice(input: {
		endpoint: string;
		p256dh: string;
		auth: string;
		name: string;
	}): DeviceRow {
		const existing = this.deviceByEndpoint(input.endpoint);
		if (existing) {
			this.db
				.update(pushSubscription)
				.set({
					p256dh: input.p256dh,
					auth: input.auth,
					name: input.name,
					lastError: null,
				})
				.where(eq(pushSubscription.id, existing.id))
				.run();
			return this.device(existing.id) as DeviceRow;
		}
		const id = randomUUID();
		this.db
			.insert(pushSubscription)
			.values({ id, ...input, createdAt: this.clock() })
			.run();
		return this.device(id) as DeviceRow;
	}

	renameDevice(id: string, name: string): boolean {
		return (
			this.db
				.update(pushSubscription)
				.set({ name })
				.where(eq(pushSubscription.id, id))
				.run().changes > 0
		);
	}

	removeDevice(id: string): boolean {
		return (
			this.db.delete(pushSubscription).where(eq(pushSubscription.id, id)).run()
				.changes > 0
		);
	}

	markDevice(id: string, ok: boolean, error: string | null): void {
		this.db
			.update(pushSubscription)
			.set(
				ok ? { lastOkAt: this.clock(), lastError: null } : { lastError: error },
			)
			.where(eq(pushSubscription.id, id))
			.run();
	}

	// ---- log ----

	log(entry: {
		eventKey: string;
		channel: NotificationChannel;
		at: number;
		result: NotificationResult;
		error?: string | null;
	}): void {
		this.db
			.insert(notificationLog)
			.values({
				eventKey: entry.eventKey.slice(0, 200),
				channel: entry.channel,
				at: entry.at,
				result: entry.result,
				error: entry.error ? entry.error.slice(0, 300) : null,
			})
			.run();
		const old = this.db
			.select({ id: notificationLog.id })
			.from(notificationLog)
			.orderBy(desc(notificationLog.id))
			.limit(1)
			.offset(LOG_KEEP)
			.get();
		if (old)
			this.db
				.delete(notificationLog)
				.where(lt(notificationLog.id, old.id + 1))
				.run();
	}

	logRows(limit: number): NotificationLogEntry[] {
		return this.db
			.select()
			.from(notificationLog)
			.orderBy(desc(notificationLog.id))
			.limit(limit)
			.all();
	}

	/** Messages tried on a channel since `since`: one per event and time, however many devices got it. Tests of the channel are not counted. */
	attemptsSince(
		channel: NotificationChannel,
		since: number,
		/**
		 * `approval`: only the approval pushes; `claude`: the other Claude pushes; `notes`: the reminders; `drop`: downloads; `other`: everything that
		 * is none of these; unset: all (the budgets are kept apart).
		 */
		budget?: "approval" | "claude" | "notes" | "drop" | "other",
	): number {
		const row = this.db
			.select({
				n: sql<number>`count(distinct ${notificationLog.eventKey} || '|' || ${notificationLog.at})`,
			})
			.from(notificationLog)
			.where(
				and(
					eq(notificationLog.channel, channel),
					gte(notificationLog.at, since),
					ne(notificationLog.eventKey, "test"),
					inArray(notificationLog.result, ["sent", "failed", "removed"]),
					...(budget === "approval"
						? [like(notificationLog.eventKey, `${NOTIFY_APPROVAL_KEY_PREFIX}%`)]
						: budget === "claude"
							? [
									like(
										notificationLog.eventKey,
										`${NOTIFY_CLAUDE_KEY_PREFIX}%`,
									),
									notLike(
										notificationLog.eventKey,
										`${NOTIFY_APPROVAL_KEY_PREFIX}%`,
									),
								]
							: budget === "notes"
								? [
										like(
											notificationLog.eventKey,
											`${NOTIFY_NOTES_KEY_PREFIX}%`,
										),
									]
								: budget === "drop"
									? [
											like(
												notificationLog.eventKey,
												`${NOTIFY_DROP_KEY_PREFIX}%`,
											),
										]
									: budget === "other"
										? [
												notLike(
													notificationLog.eventKey,
													`${NOTIFY_DROP_KEY_PREFIX}%`,
												),
												notLike(
													notificationLog.eventKey,
													`${NOTIFY_SIGNIN_KEY_PREFIX}%`,
												),
												notLike(
													notificationLog.eventKey,
													`${NOTIFY_CLAUDE_KEY_PREFIX}%`,
												),
												notLike(
													notificationLog.eventKey,
													`${NOTIFY_NOTES_KEY_PREFIX}%`,
												),
											]
										: []),
				),
			)
			.get();
		return row?.n ?? 0;
	}

	/** The result of the newest log row of this event on a channel. */
	lastResult(
		eventKey: string,
		channel: NotificationChannel,
	): NotificationResult | null {
		return (
			this.db
				.select({ result: notificationLog.result })
				.from(notificationLog)
				.where(
					and(
						eq(notificationLog.eventKey, eventKey),
						eq(notificationLog.channel, channel),
					),
				)
				.orderBy(desc(notificationLog.id))
				.limit(1)
				.get()?.result ?? null
		);
	}

	// ---- conditions that are on ----

	states(): Map<string, { since: number; lastSentAt: number | null }> {
		return new Map(
			this.db
				.select()
				.from(notificationState)
				.all()
				.map((r) => [r.key, { since: r.since, lastSentAt: r.lastSentAt }]),
		);
	}

	setState(key: string, since: number, lastSentAt: number | null): void {
		this.db
			.insert(notificationState)
			.values({ key, since, lastSentAt })
			.onConflictDoUpdate({
				target: notificationState.key,
				set: { since, lastSentAt },
			})
			.run();
	}

	deleteState(key: string): void {
		this.db
			.delete(notificationState)
			.where(eq(notificationState.key, key))
			.run();
	}

	/** How many devices there are (for the cap). */
	deviceCount(): number {
		return this.db.select({ n: count() }).from(pushSubscription).get()?.n ?? 0;
	}
}
