import { z } from "zod";
import type { OpsRole } from "./ops.js";
import { EpochMs } from "./terminal.js";

// The system's log (`journalctl`) as neod shows it. A caller names a source by its id; which entries that is, is looked up by the
// root helper of the computer the log is on. What comes back has been through `helper/log-redact.ts` there.

export interface JournalSource {
	/** `journalctl -u`: a unit, or a pattern with a `*`. At least one without: a list of patterns that match nothing is an error. */
	units?: readonly string[];
	/** A field and its value, which journald sets itself. */
	match?: string;
	/** Only on a computer of this role; without it on every one. */
	role?: OpsRole;
	label: string;
}

const NEO_UNITS = ["neo.service", "neo-power.service"] as const;
const HELPER_UNITS = ["neo-helper.service", "neo-helper.socket"] as const;
const CADDY_UNITS = ["neo-caddy.service"] as const;
const DNS_UNITS = [
	"neo-dns-lan.service",
	"neo-dns-ts.service",
	"neo-dns-locked-lan.service",
	"neo-dns-locked-ts.service",
] as const;
const SHARING_UNITS = [
	"neo-files-host.socket",
	"neo-files-host@*",
	"neo-files-roots.socket",
	"neo-files-roots@*",
	"neo-drop-files.service",
	"neo-drop-public.service",
	"neo-drop-public.socket",
	"neo-signin-public.service",
	"neo-signin-public.socket",
	"neo-memory.service",
	"neo-memory.socket",
] as const;

const SOURCES = {
	"neo-all": {
		label: "neod's services",
		units: [
			...NEO_UNITS,
			...HELPER_UNITS,
			...CADDY_UNITS,
			...DNS_UNITS,
			...SHARING_UNITS,
			"neo-cloudflared.service",
			"tailscaled.service",
		],
	},
	neo: { label: "neod", units: NEO_UNITS, role: "panel" },
	helper: { label: "Root helper", units: HELPER_UNITS },
	caddy: { label: "HTTPS gateway", units: CADDY_UNITS, role: "panel" },
	dns: { label: "Local names", units: DNS_UNITS, role: "panel" },
	sharing: {
		label: "Files, Drop, sign-in page and Memory",
		units: SHARING_UNITS,
		role: "panel",
	},
	cloudflared: {
		label: "Cloudflare tunnel",
		units: ["neo-cloudflared.service"],
		role: "panel",
	},
	tailscaled: { label: "Tailscale", units: ["tailscaled.service"] },
	updates: {
		label: "Updates and root tasks",
		units: [
			"neo-update.service",
			"neo-update-recover.service",
			"neo-self-restore.service",
			"neo-hwcheck.service",
			"neo-hwcheck-boot.service",
			"neo-docker-firewall.service",
			"neo-state-mount.service",
			"neo-state-binds.service",
			"neo-ops-restart.service",
			"neo-apt-*",
			"neo-net-*",
			"neo-drive-*",
			"neo-erase-*",
			"neo-data-disk-*",
			"neo-docker-store-*",
			"neo-preboot-*",
			"neod-rename-*",
			"neod-restart-*",
		],
	},
	jobs: {
		label: "Background jobs",
		// a pattern alone is an error where no job has run yet; this unit says nothing of its own
		units: ["neo-job-none.service", "neo-job-*"],
		role: "panel",
	},
	docker: { label: "Docker", units: ["docker.service", "containerd.service"] },
	vms: {
		label: "Virtualisation",
		units: ["libvirtd.service", "virtlogd.service"],
	},
	ssh: { label: "SSH sign-ins", units: ["ssh.service", "ssh.socket"] },
	// not `-k`, which would also ask for the current start of the host only
	kernel: { label: "Kernel", match: "_TRANSPORT=kernel" },
	all: { label: "Everything on this host" },
} as const satisfies Record<string, JournalSource>;

export type JournalSourceId = keyof typeof SOURCES;
export const JOURNAL_SOURCES: Readonly<Record<JournalSourceId, JournalSource>> =
	SOURCES;
export const JOURNAL_SOURCE_IDS = Object.keys(SOURCES) as [
	JournalSourceId,
	...JournalSourceId[],
];
export const JournalSourceIdSchema = z.enum(JOURNAL_SOURCE_IDS);

export const journalSourcesOf = (role: OpsRole): JournalSourceId[] =>
	JOURNAL_SOURCE_IDS.filter((id) => {
		const only = JOURNAL_SOURCES[id].role;
		return only === undefined || only === role;
	});

export const JOURNAL_LINES_MAX = 500;
export const JOURNAL_LINES_DEFAULT = 200;
/** One answer as JSON. A line of the connection to a box may have 1 MiB. */
export const JOURNAL_ANSWER_BYTES = 512 * 1024;
export const JOURNAL_MESSAGE_CHARS = 2000;
export const JOURNAL_SEARCH_CHARS = 100;
export const JOURNAL_BOOTS_MAX = 20;
/** `journal.read`: the look at the starts, the reading and the work on what came all have their own, shorter limits. */
export const JOURNAL_OP_TIMEOUT_MS = 25_000;
/** A search looks at every entry of its time, a portion with each request: at most this much, or one start of the host. */
export const JOURNAL_SEARCH_WINDOW_S = 7 * 86_400;
export const JOURNAL_REACH_S = 400 * 86_400;

/** Where an entry stands in the log. Journald writes it; nothing but this shape reaches a command line. */
export const JournalCursor = z
	.string()
	.regex(
		/^s=[0-9a-f]{32};i=[0-9a-f]{1,16};b=[0-9a-f]{32};m=[0-9a-f]{1,16};t=[0-9a-f]{1,16};x=[0-9a-f]{1,16}$/,
	);

const EpochSeconds = z.number().int().min(0).max(9_999_999_999);

export const JournalReadArgs = z
	.strictObject({
		source: JournalSourceIdSchema,
		/** The least serious level still shown; 7 is everything, entries without a level too. */
		priority: z.union([z.literal(3), z.literal(4), z.literal(6), z.literal(7)]),
		since: EpochSeconds.optional(),
		until: EpochSeconds.optional(),
		/** 0 is the current start of the host, -1 the one before. */
		boot: z.number().int().min(-9).max(0).optional(),
		beforeCursor: JournalCursor.optional(),
		afterCursor: JournalCursor.optional(),
		/** Plain text, never a pattern, and looked for only in what is shown: secrets are out of it before. */
		grep: z
			.string()
			.min(1)
			.max(JOURNAL_SEARCH_CHARS)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
			.regex(/^[^\u0000-\u001f\u007f]*$/)
			.optional(),
		limit: z.number().int().min(1).max(JOURNAL_LINES_MAX),
	})
	.refine((a) => !(a.beforeCursor && a.afterCursor), {
		message: "Only one direction at a time",
	})
	.refine(
		(a) => a.since === undefined || a.until === undefined || a.since < a.until,
		{ message: "The time ends before it begins" },
	);
export type JournalReadArgs = z.infer<typeof JournalReadArgs>;

/** What is wrong with the time of a request, seen from `now` (epoch seconds); null when nothing is. */
export function journalWindowProblem(
	args: Pick<JournalReadArgs, "since" | "until" | "boot" | "grep">,
	now: number,
): string | null {
	for (const at of [args.since, args.until])
		if (at !== undefined && now - at > JOURNAL_REACH_S)
			return "The log is not read that far back";
	if (args.grep === undefined || args.boot !== undefined) return null;
	if (
		args.since === undefined ||
		// a minute for a clock that is a little ahead
		Math.min(args.until ?? now, now) - args.since > JOURNAL_SEARCH_WINDOW_S + 60
	)
		return "A search needs a time of at most 7 days, or one start of the host";
	return null;
}

export const JournalEntry = z.strictObject({
	cursor: JournalCursor,
	at: EpochMs,
	/** 0 (emergency) to 7 (debug); null when the entry names none. */
	priority: z.number().int().min(0).max(7).nullable(),
	unit: z.string().max(256).nullable(),
	identifier: z.string().max(100).nullable(),
	pid: z.number().int().positive().nullable(),
	/** The start of the host it is from. */
	boot: z.string().regex(/^[0-9a-f]{32}$/),
	/** One line; a line break inside it is shown as a mark. */
	message: z.string().max(JOURNAL_MESSAGE_CHARS),
	/** How many values that looked like secrets were hidden. */
	hidden: z.number().int().min(0),
	/** How many characters the message goes on for. */
	cut: z.number().int().min(0),
});
export type JournalEntry = z.infer<typeof JournalEntry>;

export const JournalPage = z.strictObject({
	/** Newest first, in every direction. */
	entries: z.array(JournalEntry).max(JOURNAL_LINES_MAX),
	/** There is more in the direction that was read: older entries, or newer ones after `afterCursor`. */
	more: z.boolean(),
	/** Why the reading ended early; null when it did not. */
	stopped: z.enum(["time", "size", "rows"]).nullable(),
	/**
	 * When the last entry that was looked at was written, shown or not; null when none was. A search that ended early without a hit
	 * looked back to here, and goes on from `older`.
	 */
	lookedTo: EpochMs.nullable(),
	/** `beforeCursor` of the next older page, from the last entry looked at and not the last one found; null when none was. */
	older: JournalCursor.nullable(),
	/** `afterCursor` for what comes next. It moves on over entries that were left out. */
	newer: JournalCursor.nullable(),
	/** Entries left out: neod's own connection to this box, which each reading would add to. */
	own: z.number().int().min(0),
});
export type JournalPage = z.infer<typeof JournalPage>;

export const JournalBoot = z.strictObject({
	/** 0 is the current one, -1 the one before. */
	offset: z.number().int().max(0),
	id: z.string().regex(/^[0-9a-f]{32}$/),
	first: EpochMs,
	last: EpochMs,
});
export const JournalBoots = z.strictObject({
	/** Newest first. */
	boots: z.array(JournalBoot).max(JOURNAL_BOOTS_MAX),
});
export type JournalBoots = z.infer<typeof JournalBoots>;
