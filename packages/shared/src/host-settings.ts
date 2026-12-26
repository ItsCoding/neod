import { z } from "zod";

// The time zone, the clock and the name of this server (Settings > Date, time & name). The same checks run in the server and
// again in neo-helper, which never trusts what it is sent.

/** A zone as `timedatectl list-timezones` prints it: at most three parts, no dot anywhere, so no path can pass. */
export const TIME_ZONE_PATTERN = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/;
export const TimeZoneName = z
	.string()
	.max(64)
	.regex(TIME_ZONE_PATTERN, "This is not a time zone name");

/**
 * Whether times can be computed in this zone here. The host's list may hold more than that: `Factory` ("no zone set"), or a
 * zone newer than this program. neod does not offer or take such a one: its schedules run on the server's zone.
 */
export function isKnownZone(zone: string): boolean {
	if (zone === "") return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

/** The name of this server: one label, lower case. */
export const HOST_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Why a name cannot be the server's, in words for the owner, or null. Refused beside the shape: the names /etc/hosts gives to
 * this computer already, and a name that is only a number, because a browser reads such an address as an IPv4 address.
 */
export function hostNameProblem(name: string): string | null {
	if (name === "") return "Give the server a name.";
	if (!HOST_NAME_PATTERN.test(name))
		return "Use lower case letters, digits and hyphens, at most 63, with no hyphen at either end.";
	if (["localhost", "ip6-localhost", "ip6-loopback"].includes(name))
		return "That name already means this computer itself.";
	if (/^([0-9]+|0x[0-9a-f]*)$/.test(name))
		return "A name that is only a number does not work.";
	return null;
}

export const HostName = z.string().superRefine((name, ctx) => {
	const problem = hostNameProblem(name);
	if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** What Settings > Date, time & name reads (`host.time.get`). Reading needs no root. */
export const HostTimeView = z.object({
	/** The server's clock, in ms, when it answered. */
	now: z.number(),
	zone: z.string(),
	/** False for a zone set by hand that times cannot be computed in (`isKnownZone`). */
	zoneUsable: z.boolean(),
	ntp: z.object({
		/** False where the host has no time service. */
		supported: z.boolean(),
		enabled: z.boolean(),
		synchronized: z.boolean(),
	}),
	hostName: z.string(),
	/** A rename that stopped before its end, or null: where it was on its way to, and the name before it. */
	renameUnfinished: z
		.object({ to: z.string(), was: z.string().nullable() })
		.nullable(),
	/** cloud-init writes the hosts file of this server at every start: it cannot be renamed here. */
	cloudInit: z.boolean(),
	/** Where the panel is opened now, for the words of the rename. */
	open: z.object({
		/** The origins of `NEO_ORIGINS` that are built from the server's name and get one with a new name. */
		byName: z.array(z.string()),
		/** The HTTPS origins a rename leaves as they are. */
		kept: z.array(z.string()),
		/** The origin with the server's address on the home network, where `NEO_ORIGINS` allows it. */
		byAddress: z.string().nullable(),
		/** True once the panel answers over its HTTPS names only. */
		locked: z.boolean(),
	}),
	/** What this neod process started with; `id` changes with a restart of neod. */
	running: z.object({
		id: z.string(),
		zone: z.string(),
		hostName: z.string(),
	}),
	/** `ready`: changes can be made; `down`: the root helper does not answer; `old`: it does not know them yet. */
	helper: z.enum(["ready", "down", "old"]),
});
export type HostTimeView = z.infer<typeof HostTimeView>;

/** Why a server whose hosts file cloud-init writes is not renamed: said by the page, the server and the helper. */
export const CLOUD_INIT_TEXT =
	"cloud-init writes /etc/hosts at every start of this server, so a new name would not last.";

/**
 * The answer of a change that restarts neod: the `running.id` that will be gone once it did. `notRestarted`: the change is
 * saved, but neod could not restart, and why.
 */
export const HostRestarting = z.object({
	replaces: z.string(),
	notRestarted: z.string().optional(),
});

/** The answer of a helper operation that neo-helper of an older release does not have. */
export const UNKNOWN_HELPER_OPERATION = "Unknown operation";

export const OLDER_HELPER_TEXT =
	"The root helper is older than neod and cannot do this yet. Update neod again or run the installer.";
