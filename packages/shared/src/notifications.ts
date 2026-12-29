import { z } from "zod";
import { CONTROL_MESSAGE, EpochMs, noControl } from "./terminal.js";

// Notifications (refine round B7, spec 6a and 8 items 4 and 20): backup events reach the owner by e-mail (a small SMTP client of
// neo's own) and by Web Push to neo's own app on the owner's devices. The channels are general settings (Settings › Notifications);
// Backups › Settings only chooses which backup events notify. Secrets are write-only: the SMTP password and the push private key
// never leave the server, the views say `passwordSet` and nothing more.

/** The backup events that can notify. One message per state change, a reminder after 24 hours while it lasts. */
export const NotificationEvent = z.enum([
	"backup.failed",
	"backup.overdue",
	"backup.never",
	"backup.repository-unreachable",
	"backup.check-failed",
	"icloud.starting",
	"claude.approval",
	"claude.waiting",
	"claude.finished",
	"claude.failed",
	"notes.reminder",
	"drop.downloaded",
	"disk.failing",
	"disk.missing",
	"disk.wear",
	"service.down",
]);
export type NotificationEvent = z.infer<typeof NotificationEvent>;
export const NOTIFICATION_EVENTS = NotificationEvent.options;
/** Events that are sent only after the owner switched them on; every other one is on until it is switched off. */
export const NOTIFICATION_OFF_AT_FIRST: readonly NotificationEvent[] = [
	"drop.downloaded",
];

/** What each event is called to the owner, and when it fires. */
export const NOTIFICATION_EVENT_LABEL: Record<
	NotificationEvent,
	{ title: string; hint: string }
> = {
	"backup.failed": {
		title: "A backup failed",
		hint: "The newest run of an item did not finish.",
	},
	"backup.overdue": {
		title: "A backup is overdue",
		hint: "A planned backup did not start within two hours.",
	},
	"backup.never": {
		title: "An item was never backed up",
		hint: "Backups are set up but an item has no backup yet.",
	},
	"backup.repository-unreachable": {
		title: "The repository cannot be reached",
		hint: "The share with the backups is not available.",
	},
	"backup.check-failed": {
		title: "The weekly check failed",
		hint: "The repository check found a problem.",
	},
	"icloud.starting": {
		title: "A scheduled iCloud backup is about to start",
		hint: "One minute before, so you know the Apple sign-in request that follows is neod's. Push only.",
	},
	"claude.approval": {
		title: "Claude Code needs you",
		hint: "A session you let neod answer waits for an approval, a question, a plan or a form, or one on a saved server shows a dialog.",
	},
	"claude.waiting": {
		title: "Claude Code waits for you",
		hint: "A session shows a permission prompt or a question for 20 seconds while nobody has its chat open. Push only.",
	},
	"claude.finished": {
		title: "Claude Code finished",
		hint: "A turn of a minute or more ended while nobody had the chat open. Push only.",
	},
	"claude.failed": {
		title: "Claude Code stopped with an error",
		hint: "A turn ended on a rate limit or another API error. Push only.",
	},
	"notes.reminder": {
		title: "A to-do is due",
		hint: "The reminder of an entry in a to-do list of Notes. Push only.",
	},
	"drop.downloaded": {
		title: "When something is downloaded",
		hint: "Somebody took the file of a link you made in Drop. At most one message an hour for each link. Push only.",
	},
	"disk.failing": {
		title: "A drive is failing",
		hint: "The drive's own readings say that it may stop working soon.",
	},
	"disk.missing": {
		title: "A data disk is missing",
		hint: "A data disk has not been connected for two minutes. What uses it waits.",
	},
	"disk.wear": {
		title: "A drive shows early signs of wear",
		hint: "A warning in the drive's readings, or less than a year left at the rate it is written to. E-mail only.",
	},
	"service.down": {
		title: "A service of neod stopped",
		hint: "The HTTPS gateway, local names, the tunnel, Tailscale or the root helper has been down for two minutes.",
	},
};

/** The kinds, grouped by where the owner switches them: the backups card shows `backups`, the Claude card `claude`. */
export const NOTIFICATION_GROUPS: {
	backups: NotificationEvent[];
	claude: NotificationEvent[];
	notes: NotificationEvent[];
	drop: NotificationEvent[];
	disks: NotificationEvent[];
	system: NotificationEvent[];
} = {
	backups: NOTIFICATION_EVENTS.filter(
		(e) =>
			!e.startsWith("claude.") &&
			!e.startsWith("notes.") &&
			!e.startsWith("drop.") &&
			!e.startsWith("disk.") &&
			!e.startsWith("service."),
	),
	claude: NOTIFICATION_EVENTS.filter((e) => e.startsWith("claude.")),
	notes: NOTIFICATION_EVENTS.filter((e) => e.startsWith("notes.")),
	drop: NOTIFICATION_EVENTS.filter((e) => e.startsWith("drop.")),
	disks: NOTIFICATION_EVENTS.filter((e) => e.startsWith("disk.")),
	system: NOTIFICATION_EVENTS.filter((e) => e.startsWith("service.")),
};

export const NotificationChannel = z.enum(["email", "push"]);
export type NotificationChannel = z.infer<typeof NotificationChannel>;

/** At most this many messages per channel in one hour; more are held back until the hour allows them. */
export const NOTIFY_MAX_PER_HOUR = 20;
/**
 * Approval pushes (`claude.approval`) have a budget of their own, so a session that asks all the time can neither be starved by
 * other alerts nor starve them (a backup failure must always get through).
 */
export const NOTIFY_APPROVAL_MAX_PER_HOUR = 60;
/** The event kind whose log keys start with this are counted in the approval budget. */
export const NOTIFY_APPROVAL_KEY_PREFIX = "claude.approval:";
/**
 * The other Claude pushes (waiting, finished, failed) have a third budget: they can neither use up the shared one (a backup
 * failure must always get through) nor be starved by it. The notifier keeps its own, lower cap on top of this one.
 */
export const NOTIFY_CLAUDE_MAX_PER_HOUR = 20;
/** Log keys of every Claude event start with this; those that are not approvals are counted in the Claude budget. */
export const NOTIFY_CLAUDE_KEY_PREFIX = "claude.";
/**
 * Log keys of the pushes about a browser that waits for approval. They have their own limit (`APPROVAL_PUSHES_PER_HOUR`,
 * kept with the waiting browsers) and take nothing from the shared budget.
 */
export const NOTIFY_SIGNIN_KEY_PREFIX = "signin.browser:";
/**
 * Reminders of to-dos have a budget of their own, so they take nothing from backup messages and get nothing taken. What goes
 * beyond it comes together in one message.
 */
export const NOTIFY_NOTES_MAX_PER_HOUR = 30;
/** Log keys of reminders start with this; they are counted in their own budget. */
export const NOTIFY_NOTES_KEY_PREFIX = "notes.reminder:";
/** Messages about downloads have a budget of their own: guests cause them, and must not use up the one of backup messages. */
export const NOTIFY_DROP_MAX_PER_HOUR = 20;
/** Log keys of messages about downloads start with this; they are counted in their own budget. */
export const NOTIFY_DROP_KEY_PREFIX = "drop.downloaded:";
/** A condition that lasts is mentioned again after this long. */
export const NOTIFY_REMINDER_MS = 24 * 60 * 60 * 1000;
/** How many log rows the page shows. */
export const NOTIFY_LOG_SHOWN = 200;
export const MAX_RECIPIENTS = 5;

// ---- e-mail ----

export const SmtpSecurity = z.enum(["starttls", "tls", "none"]);
export type SmtpSecurity = z.infer<typeof SmtpSecurity>;

/** A host name or an IP address, nothing else (no URL, no space, no control character). */
export const SmtpHost = z
	.string()
	.min(1)
	.max(253)
	.regex(/^[A-Za-z0-9._:-]+$/, "must be a host name or an IP address");

export const SmtpPort = z.number().int().min(1).max(65535);

/**
 * One plain address, `name@host`: no display name, no comment, no angle brackets, no quote, no space and no control character, so
 * it can never carry a second header or a second command (CR and LF are control characters).
 */
export const MailAddress = z
	.string()
	.min(3)
	.max(254)
	.regex(
		/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/,
		"must be an address like name@example.org",
	);

const SmtpUser = z.string().max(200).refine(noControl, CONTROL_MESSAGE);
/** The password as typed: any text without CR, LF or NUL (a space inside is fine). */
export const SmtpPassword = z
	.string()
	.min(1)
	.max(500)
	.refine((v) => !/[\r\n\0]/.test(v), CONTROL_MESSAGE);

const SmtpFields = {
	host: SmtpHost,
	port: SmtpPort,
	security: SmtpSecurity,
	/** Empty: no login. */
	user: SmtpUser,
	from: MailAddress,
	to: z.array(MailAddress).min(1).max(MAX_RECIPIENTS),
};

/** What the owner sets. The password is write-only: leave it out to keep the stored one, `clearPassword` removes it. */
export const SmtpInput = z.strictObject({
	...SmtpFields,
	password: SmtpPassword.optional(),
	clearPassword: z.boolean().optional(),
});
export type SmtpInput = z.infer<typeof SmtpInput>;

/** What is stored, as the owner sees it. `null` while nothing is set. */
export const SmtpSettings = z.strictObject({
	...SmtpFields,
	passwordSet: z.boolean(),
});
export type SmtpSettings = z.infer<typeof SmtpSettings>;

// ---- push ----

const Base64Url = /^[A-Za-z0-9_-]+$/;

/** The push service's address for one browser: a web address. That it is https and on a known push service is the server's allowlist (`checkPushEndpoint`), at subscribe time and again at every send. */
export const PushEndpoint = z
	.string()
	.min(10)
	.max(1000)
	.refine((v) => {
		try {
			return ["https:", "http:"].includes(new URL(v).protocol);
		} catch {
			return false;
		}
	}, "must be a web address");

export const PushDeviceName = z
	.string()
	.trim()
	.min(1)
	.max(80)
	.refine(noControl, CONTROL_MESSAGE);

/** `PushSubscription.toJSON()` of the browser plus a name for the device. */
export const PushSubscribeInput = z.strictObject({
	endpoint: PushEndpoint,
	/** The browser's P-256 public key (65 bytes, uncompressed), base64url. */
	p256dh: z.string().min(80).max(100).regex(Base64Url),
	/** The browser's 16-byte authentication secret, base64url. */
	auth: z.string().min(20).max(30).regex(Base64Url),
	name: PushDeviceName,
});
export type PushSubscribeInput = z.infer<typeof PushSubscribeInput>;

export const PushDeviceView = z.strictObject({
	id: z.string().min(1).max(60),
	name: PushDeviceName,
	/** Where the endpoint lives (`fcm.googleapis.com`), never the endpoint itself. */
	service: z.string().max(253),
	createdAt: EpochMs,
	lastOkAt: EpochMs.nullable(),
	lastError: z.string().max(300).nullable(),
});
export type PushDeviceView = z.infer<typeof PushDeviceView>;

export const PushDeviceIdInput = z.strictObject({
	id: z.string().min(1).max(60),
});
export const PushRenameInput = z.strictObject({
	id: z.string().min(1).max(60),
	name: PushDeviceName,
});
export const PushUnsubscribeInput = z.strictObject({
	/** The device's own endpoint, when the browser unsubscribes itself (its id is not known to it). */
	id: z.string().min(1).max(60).optional(),
	endpoint: PushEndpoint.optional(),
});
export const PushPublicKey = z.strictObject({
	/** The VAPID public key, base64url of the uncompressed point (`applicationServerKey`). */
	key: z.string().min(80).max(100).regex(Base64Url),
});

// ---- events, log, view ----

export const NotificationEventsSet = z.strictObject({
	event: NotificationEvent,
	enabled: z.boolean(),
});

export const NotificationEventSwitches = z.record(
	NotificationEvent,
	z.boolean(),
);
export type NotificationEventSwitches = z.infer<
	typeof NotificationEventSwitches
>;

export const NotificationResult = z.enum([
	"sent",
	"failed",
	"rate-limited",
	"removed",
]);
export type NotificationResult = z.infer<typeof NotificationResult>;

export const NotificationLogEntry = z.strictObject({
	id: z.number().int().nonnegative(),
	/** The event and what it is about, `backup.failed:stack-1`, or `test`. */
	eventKey: z.string().max(200),
	channel: NotificationChannel,
	at: EpochMs,
	result: NotificationResult,
	/** A short sentence, never the text of the other side's reply beyond its code. */
	error: z.string().max(300).nullable(),
});
export type NotificationLogEntry = z.infer<typeof NotificationLogEntry>;

export const NotificationsView = z.strictObject({
	smtp: SmtpSettings.nullable(),
	events: NotificationEventSwitches,
	push: z.strictObject({
		/** The server can seal the push key (the data key is loaded). */
		available: z.boolean(),
		devices: z.array(PushDeviceView),
		/** How many of them a message would go to now: none of a device that is signed out, none without the push key. */
		reachable: z.number().int().nonnegative(),
	}),
	/** Secrets can be stored (the data key is loaded); without it the SMTP password cannot be kept. */
	secretsAvailable: z.boolean(),
});
export type NotificationsView = z.infer<typeof NotificationsView>;

export const NotificationTestResult = z.strictObject({
	ok: z.boolean(),
	/** A fixed sentence for the owner. */
	message: z.string().max(300),
});
export type NotificationTestResult = z.infer<typeof NotificationTestResult>;

/** The page a notification opens: a path of this panel, never an address of another site. */
export const NotificationHref = z
	.string()
	.max(300)
	.regex(/^\/(?!\/)[^\\\s]*$/, "must be a path of this panel");
