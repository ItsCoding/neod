import { createECDH } from "node:crypto";
import {
	BROWSER_NETWORK,
	type BrowserRequest,
	NeoError,
	NOTIFY_APPROVAL_MAX_PER_HOUR,
	NOTIFY_CLAUDE_MAX_PER_HOUR,
	NOTIFY_DROP_MAX_PER_HOUR,
	NOTIFY_LOG_SHOWN,
	NOTIFY_MAX_PER_HOUR,
	NOTIFY_REMINDER_MS,
	NOTIFY_SIGNIN_KEY_PREFIX,
	type NotificationChannel,
	type NotificationEvent,
	NotificationHref,
	type NotificationLogEntry,
	type NotificationsView,
	type NotificationTestResult,
	type PushDeviceView,
	type PushSubscribeInput,
	type SmtpInput,
} from "@neo/shared";
import type { JWK } from "jose";
import type { SecretStore } from "../secrets/store.js";
import { checkPushEndpoint, type PushAllow } from "./push-hosts.js";
import {
	type SmtpConfig,
	SmtpError,
	type SmtpOptions,
	type SmtpResult,
	sendMail,
} from "./smtp.js";
import type { DeviceRow, NotifyStore } from "./store.js";
import {
	createPushSender,
	DEFAULT_VAPID_SUBJECT,
	fromB64u,
	generateVapidKeys,
	type PushOptions,
	type PushPost,
	type PushSender,
	publicKeyOf,
	type VapidKeys,
} from "./webpush.js";

// The notifications service (B7): e-mail and Web Push to neo's own app. `send` delivers one message to every channel that is set
// up (event switches, a limit of 20 messages per channel and hour, every attempt in the log); `reconcile` turns the conditions that
// are on right now into one message per change and a reminder after 24 hours. Secrets (the SMTP password, the VAPID private key)
// are sealed in the vault, only read to use them, and never returned, logged or put into an error.

export const SMTP_PASSWORD_SECRET = "notify/smtp-password";
export const VAPID_SECRET = "notify/vapid-key";
const MAX_DEVICES = 20;
const HOUR = 3_600_000;
/** A message nobody received (all channels failed or held back) is tried again after this long, three times at most. */
const RETRY_MS = 15 * 60_000;
const RETRIES = 3;

export interface NotifyEvent {
	/** The event and what it is about, `backup.failed:stack-1`: the same key is one condition. */
	key: string;
	kind: NotificationEvent;
	title: string;
	body: string;
	/** A path of this panel the notification opens. */
	href: string;
	/** Delivered on this channel alone. */
	only?: NotificationChannel;
	/** How long a condition that lasts waits for its reminder (default 24 hours). */
	remindMs?: number;
}

export interface Delivery {
	/** The event's switch is off, or no channel is set up. Nothing was tried. */
	idle: boolean;
	delivered: number;
	failed: number;
	/** Held back by the limit of messages per hour. */
	held: number;
}

export interface NotifyDeps {
	store: NotifyStore;
	secrets: Pick<SecretStore, "available" | "get" | "put" | "delete" | "has">;
	clock: () => number;
	/** Where the panel lives (`https://neo.example`), to put a link into mails. */
	baseUrl?: () => string | undefined;
	/** The VAPID `sub`: a mailto: or https address of whoever runs this neo. */
	subject?: () => string;
	allow?: PushAllow;
	/** Seams for tests and for the mock host. */
	mail?: (
		config: SmtpConfig,
		message: { subject: string; text: string },
		options?: SmtpOptions,
	) => Promise<SmtpResult>;
	/** What is said after EHLO: the name of this host (a mail server may refuse `localhost`). */
	ehloName?: () => string;
	post?: PushPost;
	onError?: (what: string, error: unknown) => void;
}

const clip = (text: string, max: number) =>
	text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The budget an event is counted in, and how many messages of it go out in an hour. */
function budgetOf(kind: NotificationEvent): {
	name: "approval" | "claude" | "drop" | "other";
	max: number;
} {
	if (kind === "claude.approval")
		return { name: "approval", max: NOTIFY_APPROVAL_MAX_PER_HOUR };
	if (kind.startsWith("claude."))
		return { name: "claude", max: NOTIFY_CLAUDE_MAX_PER_HOUR };
	if (kind.startsWith("drop."))
		return { name: "drop", max: NOTIFY_DROP_MAX_PER_HOUR };
	return { name: "other", max: NOTIFY_MAX_PER_HOUR };
}

export class NotifyService {
	private vapid: VapidKeys | undefined;
	private making: Promise<VapidKeys> | undefined;
	private readonly push: PushSender;
	private readonly retries = new Map<string, { at: number; n: number }>();
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly d: NotifyDeps) {
		this.push = createPushSender({
			keys: () => this.keys(false),
			...(d.allow ? { allow: d.allow } : {}),
			...(d.post ? { post: d.post } : {}),
			clock: d.clock,
		});
	}

	// ---- settings ----

	view(): NotificationsView {
		const smtp = this.d.store.smtp();
		return {
			smtp: smtp ? { ...smtp, passwordSet: this.passwordSet() } : null,
			events: this.d.store.events(),
			push: {
				available: this.d.secrets.available,
				devices: this.d.store.devices().map(deviceView),
				reachable: this.d.secrets.available
					? this.d.store.deliverable().length
					: 0,
			},
			secretsAvailable: this.d.secrets.available,
		};
	}

	private passwordSet(): boolean {
		return this.d.secrets.available && this.d.secrets.has(SMTP_PASSWORD_SECRET);
	}

	setSmtp(input: SmtpInput): NotificationsView {
		if (input.password !== undefined && input.clearPassword)
			throw new NeoError("INVALID", "Set a password or remove it, not both.");
		// The stored password only ever goes to the server it was typed for: another host, port, security or user needs it typed again,
		// so a session that changes the host cannot make neo hand the password to a server of its own.
		const before = this.d.store.smtp();
		const moved =
			before !== null &&
			(before.host !== input.host ||
				before.port !== input.port ||
				before.security !== input.security ||
				before.user !== input.user);
		const keeps =
			input.password === undefined &&
			!input.clearPassword &&
			!moved &&
			this.passwordSet();
		if (input.user !== "" && input.password === undefined && !keeps)
			throw new NeoError(
				"INVALID",
				moved
					? "The server or user changed: enter the password again."
					: "Enter the password for that user.",
			);
		if (input.password !== undefined) {
			if (!this.d.secrets.available)
				throw new NeoError(
					"UNAVAILABLE",
					"Secrets cannot be stored on this server.",
				);
			this.d.secrets.put(SMTP_PASSWORD_SECRET, input.password);
		} else if (!keeps && this.d.secrets.available) {
			this.d.secrets.delete(SMTP_PASSWORD_SECRET);
		}
		const { password: _password, clearPassword: _clear, ...stored } = input;
		this.d.store.setSmtp({ ...stored, to: [...new Set(stored.to)] });
		return this.view();
	}

	setEvent(event: NotificationEvent, enabled: boolean): NotificationsView {
		this.d.store.setEvent(event, enabled);
		return this.view();
	}

	/** How many devices get push messages. */
	deviceCount(): number {
		return this.d.store.deviceCount();
	}

	private readonly deviceListeners = new Set<() => void>();

	/** Told when a device that was not known gets push messages from now on. Returns how to stop being told. */
	onDeviceAdded(listener: () => void): () => void {
		this.deviceListeners.add(listener);
		return () => this.deviceListeners.delete(listener);
	}

	/** How many of them belong to an approved device: who can be told of a waiting browser. */
	approvedDeviceCount(): number {
		return this.d.store.approvedDevices().length;
	}

	/** How many reminders were tried since `since`, for their own limit. */
	notesSentSince(since: number): number {
		return this.d.store.attemptsSince("push", since, "notes");
	}

	/** Whether the owner left this event's switch on. */
	eventOn(event: NotificationEvent): boolean {
		return this.d.store.events()[event] !== false;
	}

	log(): NotificationLogEntry[] {
		return this.d.store.logRows(NOTIFY_LOG_SHOWN);
	}

	// ---- push devices ----

	/** The VAPID public key, made (and the private half sealed) on first use. */
	async vapidPublicKey(): Promise<string> {
		const keys = await this.keys(true);
		if (!keys) throw new NeoError("UNAVAILABLE", "Push is not available here.");
		return keys.publicKey;
	}

	/** The key pair from the vault; with `create`, made once when there is none (concurrent callers share the one being made). */
	private async keys(create: boolean): Promise<VapidKeys | null> {
		if (this.vapid) return this.vapid;
		if (!this.d.secrets.available) return null;
		const stored = this.d.secrets.get(VAPID_SECRET)?.reveal();
		if (stored) {
			const privateJwk = JSON.parse(stored) as JWK;
			this.vapid = { privateJwk, publicKey: publicKeyOf(privateJwk) };
			return this.vapid;
		}
		if (!create) return null;
		this.making ??= generateVapidKeys().then((made) => {
			this.d.secrets.put(VAPID_SECRET, JSON.stringify(made.privateJwk));
			this.vapid = made;
			this.making = undefined;
			return made;
		});
		return this.making;
	}

	/** `deviceId`: the approved device that subscribes (`login_device.id`). */
	subscribe(input: PushSubscribeInput, deviceId?: string): PushDeviceView {
		const verdict = checkPushEndpoint(input.endpoint, this.d.allow);
		if (!verdict.ok)
			throw new NeoError(
				"INVALID",
				"That push service is not supported by this panel.",
			);
		try {
			const probe = createECDH("prime256v1");
			probe.generateKeys();
			probe.computeSecret(fromB64u(input.p256dh));
			if (fromB64u(input.auth).length !== 16) throw new Error("auth");
		} catch {
			throw new NeoError("INVALID", "The device's push keys are not valid.");
		}
		const known = this.d.store.deviceByEndpoint(input.endpoint);
		if (!known && this.d.store.deviceCount() >= MAX_DEVICES)
			throw new NeoError(
				"INVALID",
				`At most ${MAX_DEVICES} devices can get push messages. Remove one first.`,
			);
		const row = this.d.store.upsertDevice(input);
		if (deviceId) this.d.store.bindDevice(row.id, deviceId);
		const device = deviceView(row);
		if (!known) for (const listener of this.deviceListeners) listener();
		return device;
	}

	/**
	 * A browser that subscribed before says which approved device it is. Only an existing subscription, shown by its own
	 * keys, is bound: nothing is added, so a removed one stays removed.
	 */
	claim(
		input: { endpoint: string; p256dh: string; auth: string },
		deviceId: string,
	): boolean {
		const row = this.d.store.deviceByEndpoint(input.endpoint);
		if (!row || row.p256dh !== input.p256dh || row.auth !== input.auth)
			return false;
		this.d.store.bindDevice(row.id, deviceId);
		return true;
	}

	unsubscribe(input: {
		id?: string | undefined;
		endpoint?: string | undefined;
	}): void {
		const row = input.id
			? this.d.store.device(input.id)
			: input.endpoint
				? this.d.store.deviceByEndpoint(input.endpoint)
				: null;
		if (row) this.d.store.removeDevice(row.id);
	}

	renameDevice(id: string, name: string): PushDeviceView {
		if (!this.d.store.renameDevice(id, name))
			throw new NeoError("NOT_FOUND", "No such device");
		return deviceView(this.d.store.device(id) as DeviceRow);
	}

	// ---- tests ----

	async testEmail(): Promise<NotificationTestResult> {
		const smtp = this.d.store.smtp();
		if (!smtp)
			return { ok: false, message: "Set up e-mail first, then try again." };
		const at = this.d.clock();
		try {
			const r = await this.mail(
				smtp,
				"neod test message",
				"This is a test from neod. If you can read it, e-mail works.",
			);
			this.d.store.log({
				eventKey: "test",
				channel: "email",
				at,
				result: "sent",
				error: r.refused > 0 ? `${r.refused} recipient(s) refused` : null,
			});
			return {
				ok: true,
				message:
					r.refused > 0
						? "The test was sent, but the server refused some recipients."
						: "The test was sent. Look for it in your inbox.",
			};
		} catch (error) {
			const message = failureSentence(error);
			this.d.store.log({
				eventKey: "test",
				channel: "email",
				at,
				result: "failed",
				error: message,
			});
			return { ok: false, message };
		}
	}

	/** A test message to every device, or to one. */
	async testPush(id?: string): Promise<NotificationTestResult> {
		const devices = this.d.store
			.deliverable()
			.filter((d) => id === undefined || d.id === id);
		if (devices.length === 0)
			return {
				ok: false,
				message: "No device has push turned on yet.",
			};
		const at = this.d.clock();
		const tally = await this.pushTo(
			devices,
			{
				title: "neod test message",
				body: "Push messages reach this device.",
				href: "/",
				tag: "test",
			},
			"test",
			at,
		);
		return tally.sent > 0
			? {
					ok: true,
					message:
						tally.sent === devices.length
							? "The test was sent."
							: "The test was sent to some devices.",
				}
			: { ok: false, message: tally.error ?? "The test could not be sent." };
	}

	// ---- sending ----

	private async mail(
		smtp: NonNullable<ReturnType<NotifyStore["smtp"]>>,
		subject: string,
		text: string,
	): Promise<SmtpResult> {
		const password = this.d.secrets.available
			? this.d.secrets.get(SMTP_PASSWORD_SECRET)?.reveal()
			: undefined;
		const send = this.d.mail ?? ((c, m, o) => sendMail(c, m, o));
		const ehloName = this.d.ehloName?.();
		return send(
			{ ...smtp, ...(password !== undefined ? { password } : {}) },
			{ subject, text },
			ehloName ? { ehloName } : {},
		);
	}

	/**
	 * Approval pushes are counted against their own budget, the other Claude pushes (waiting, finished, failed) against a second
	 * one, downloads from Drop against a third, and every other message against the shared one, so none of them can use up
	 * another's hour.
	 */
	private limited(
		channel: NotificationChannel,
		at: number,
		event: NotifyEvent,
	): boolean {
		// Reminders keep their own limit (notes/db-reminders.ts): what is beyond it comes together in one message.
		if (event.kind === "notes.reminder") return false;
		const { name, max } = budgetOf(event.kind);
		return this.d.store.attemptsSince(channel, at - HOUR, name) >= max;
	}

	private heldBack(
		event: NotifyEvent,
		channel: NotificationChannel,
		at: number,
	): void {
		// A heads-up is said once and never sent later (the run it announces has started by then): it is not "waiting", and each one
		// is its own message. A Claude push is never sent later either (the dialog or the turn it announces is answered or old by then),
		// nor one about a download (Drop's list says it).
		if (
			event.kind === "icloud.starting" ||
			event.kind.startsWith("claude.") ||
			event.kind.startsWith("drop.")
		) {
			const { max } = budgetOf(event.kind);
			this.d.store.log({
				eventKey: event.key,
				channel,
				at,
				result: "rate-limited",
				error: `More than ${max} messages in an hour; this one was not sent.`,
			});
			return;
		}
		// once per held-back message, not once per try
		if (this.d.store.lastResult(event.key, channel) !== "rate-limited")
			this.d.store.log({
				eventKey: event.key,
				channel,
				at,
				result: "rate-limited",
				error: `More than ${NOTIFY_MAX_PER_HOUR} messages in an hour; this one waits.`,
			});
	}

	/**
	 * Delivers one message to every channel that is set up (`only`: to that channel alone). Never throws: a failure is in the log
	 * and in the tally.
	 */
	async send(
		event: NotifyEvent,
		opts: { reminder?: boolean; only?: NotificationChannel } = {},
	): Promise<Delivery> {
		const tally: Delivery = { idle: true, delivered: 0, failed: 0, held: 0 };
		if (this.d.store.events()[event.kind] === false) return tally;
		const at = this.d.clock();
		const title = clip(
			opts.reminder ? `Reminder: ${event.title}` : event.title,
			150,
		);
		const href = NotificationHref.safeParse(event.href).success
			? event.href
			: "/";

		const smtp =
			opts.only && opts.only !== "email" ? null : this.d.store.smtp();
		if (smtp) {
			tally.idle = false;
			if (this.limited("email", at, event)) {
				tally.held += 1;
				this.heldBack(event, "email", at);
			} else {
				const base = this.d.baseUrl?.();
				const text = `${event.body}${base ? `\n\nOpen in neod: ${base.replace(/\/$/, "")}${href}` : ""}`;
				try {
					const r = await this.mail(smtp, `[neod] ${title}`, text);
					tally.delivered += 1;
					this.d.store.log({
						eventKey: event.key,
						channel: "email",
						at,
						result: "sent",
						error: r.refused > 0 ? `${r.refused} recipient(s) refused` : null,
					});
				} catch (error) {
					tally.failed += 1;
					this.d.store.log({
						eventKey: event.key,
						channel: "email",
						at,
						result: "failed",
						error: failureSentence(error),
					});
				}
			}
		}

		const devices =
			opts.only && opts.only !== "push" ? [] : this.d.store.deliverable();
		if (devices.length > 0) {
			tally.idle = false;
			if (this.limited("push", at, event)) {
				tally.held += 1;
				this.heldBack(event, "push", at);
			} else {
				const r = await this.pushTo(
					devices,
					{ title, body: clip(event.body, 300), href, tag: event.key },
					event.key,
					at,
				);
				if (r.sent > 0) tally.delivered += 1;
				else tally.failed += 1;
			}
		}
		return tally;
	}

	/**
	 * A browser waits for the owner's approval: a push, and no e-mail, to the approved devices alone, kept by the push service
	 * no longer than the browser waits. `claim` gives the right to one of the hour's few messages and is asked only when
	 * there is somebody to send to. The message says who waits, never the code (the request holds none).
	 */
	async browserWaiting(
		request: BrowserRequest,
		claim: () => boolean,
		zone?: string,
	): Promise<void> {
		const devices = this.d.store.approvedDevices();
		if (devices.length === 0 || !claim()) return;
		const time = new Intl.DateTimeFormat("en-GB", {
			hour: "2-digit",
			minute: "2-digit",
			...(zone ? { timeZone: zone } : {}),
		}).format(request.createdAt);
		const key = `${NOTIFY_SIGNIN_KEY_PREFIX}${request.id}`;
		await this.pushTo(
			devices,
			{
				title: "A new browser is waiting",
				body: `${request.browser}, ${BROWSER_NETWORK[request.network]}, ${time}. Tap to answer.`,
				href: `/?approve=${request.id}`,
				tag: key,
			},
			key,
			this.d.clock(),
			{ ttlSeconds: 300, urgency: "high" },
		);
	}

	private async pushTo(
		devices: DeviceRow[],
		payload: { title: string; body: string; href: string; tag: string },
		eventKey: string,
		at: number,
		options?: PushOptions,
	): Promise<{ sent: number; error: string | null }> {
		let sent = 0;
		let firstError: string | null = null;
		for (const device of devices) {
			const outcome = await this.push.send(
				device,
				payload,
				this.d.subject?.() ?? DEFAULT_VAPID_SUBJECT,
				options,
			);
			if (outcome.kind === "sent") {
				sent += 1;
				// the message is out: a failing note of it (a busy database) must not turn it into a failure of the send
				try {
					this.d.store.markDevice(device.id, true, null);
					this.d.store.log({
						eventKey,
						channel: "push",
						at,
						result: "sent",
						error: null,
					});
				} catch (error) {
					this.d.onError?.("push bookkeeping", error);
				}
			} else if (outcome.kind === "gone") {
				// 404 or 410: the browser dropped the subscription for good
				this.d.store.removeDevice(device.id);
				this.d.store.log({
					eventKey,
					channel: "push",
					at,
					result: "removed",
					error: `${device.name}: the device no longer receives push messages and was removed.`,
				});
				firstError ??=
					"The device no longer receives push messages and was removed.";
			} else {
				this.d.store.markDevice(device.id, false, outcome.message);
				this.d.store.log({
					eventKey,
					channel: "push",
					at,
					result: "failed",
					error: `${device.name}: ${outcome.message}`,
				});
				firstError ??= outcome.message;
			}
		}
		return { sent, error: firstError };
	}

	// ---- conditions ----

	/**
	 * Makes the messages match the conditions that are on now. A condition that is new is sent at once, one that lasts is sent again
	 * after 24 hours, one that ended is forgotten (so the next time is new again). Runs one at a time.
	 */
	reconcile(
		active: NotifyEvent[],
		/** The conditions of this watcher are the ones whose key starts so; the others are left as they are. */
		opts: { prefix?: string } = {},
	): Promise<void> {
		const run = this.chain.then(() =>
			this.reconcileNow(active, opts.prefix ?? ""),
		);
		this.chain = run.catch(() => undefined);
		return run;
	}

	private async reconcileNow(
		active: NotifyEvent[],
		prefix: string,
	): Promise<void> {
		const states = this.d.store.states();
		const now = this.d.clock();
		const keys = new Set(active.map((e) => e.key));
		for (const key of states.keys())
			if (key.startsWith(prefix) && !keys.has(key)) {
				this.d.store.deleteState(key);
				this.retries.delete(key);
			}
		for (const event of active) {
			const st = states.get(event.key);
			const since = st?.since ?? now;
			let due: boolean;
			if (!st) due = true;
			else if (st.lastSentAt === null)
				due = (this.retries.get(event.key)?.at ?? 0) <= now;
			else due = now - st.lastSentAt >= (event.remindMs ?? NOTIFY_REMINDER_MS);
			if (!st) this.d.store.setState(event.key, since, null);
			if (!due) continue;
			const result = await this.send(event, {
				reminder: st?.lastSentAt != null,
				...(event.only ? { only: event.only } : {}),
			});
			const nobodyGotIt = !result.idle && result.delivered === 0;
			const tries = this.retries.get(event.key)?.n ?? 0;
			if (nobodyGotIt && tries < RETRIES) {
				this.retries.set(event.key, { at: now + RETRY_MS, n: tries + 1 });
				continue;
			}
			this.retries.delete(event.key);
			this.d.store.setState(event.key, since, now);
		}
	}
}

function deviceView(row: DeviceRow): PushDeviceView {
	let service = "";
	try {
		service = new URL(row.endpoint).hostname;
	} catch {
		service = "";
	}
	return {
		id: row.id,
		name: row.name,
		service,
		createdAt: row.createdAt,
		lastOkAt: row.lastOkAt,
		lastError: row.lastError,
	};
}

/** A sentence for the owner; only fixed text of ours, never the server's words and never a secret. */
function failureSentence(error: unknown): string {
	if (error instanceof SmtpError) return error.message;
	return "The message could not be sent.";
}
