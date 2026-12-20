import { z } from "zod";

// The connectivity monitor (activity spec, component 4): a list of targets the owner can edit, probed on an interval, with a
// state per target, an internet state from a quorum of the internet targets, outage records and an uptime history.

export const MAX_TARGETS = 30;
/** The quorum of internet targets that must answer for the internet to count as up. */
export const DEFAULT_QUORUM = 2;

export const TargetKind = z.enum(["icmp", "tcp", "https", "dns", "builtin"]);
export type TargetKind = z.infer<typeof TargetKind>;

/** `internet` targets vote on the internet state; the others are shown and recorded on their own. */
export const TargetGroup = z.enum(["internet", "network", "service"]);
export type TargetGroup = z.infer<typeof TargetGroup>;

/** What neo knows by itself: the router, the Cloudflare tunnel, Tailscale and the NAS shares. */
export const BuiltinKey = z.enum(["gateway", "tunnel", "tailscale", "nas"]);
export type BuiltinKey = z.infer<typeof BuiltinKey>;

const NAME_RE =
	/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** A strict IPv4 literal: four decimal octets, no leading zeros (inet_aton would read them as octal). */
export function isStrictIpv4(text: string): boolean {
	const m = IPV4_RE.exec(text);
	return (
		m
			?.slice(1)
			.every((o) => Number(o) <= 255 && !(o.length > 1 && o.startsWith("0"))) ??
		false
	);
}

/** An IPv4 literal or a plain DNS name (lower case letters, digits, dots and dashes). Never a URL, a port or an IPv6 address. */
export const ProbeHost = z
	.string()
	.trim()
	.toLowerCase()
	.refine(
		(value) =>
			isStrictIpv4(value) || (NAME_RE.test(value) && !/^[0-9.]+$/.test(value)),
		{ message: "must be an IPv4 address or a host name" },
	);

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

const TargetName = z
	.string()
	.trim()
	.min(1)
	.max(60)
	.refine((value) => !CONTROL.test(value), {
		message: "must not contain control characters",
	});

/** The https check: `https://` only, no user name or password, a name or an IPv4 literal, at most 2048 characters. */
export function checkProbeUrl(text: string): string | null {
	if (text.length > 2048) return "That address is too long";
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return "That is not a web address";
	}
	if (url.protocol !== "https:")
		return "Only https:// addresses can be checked";
	if (url.username || url.password)
		return "An address with a user name or password cannot be checked";
	const host = url.hostname.toLowerCase();
	if (host.startsWith("[")) return "IPv6 addresses cannot be checked yet";
	if (!isStrictIpv4(host) && (!NAME_RE.test(host) || /^[0-9.]+$/.test(host)))
		return "That host name is not valid";
	return null;
}

const fieldsOf = (kind: z.infer<typeof TargetKind>) =>
	({
		icmp: { host: true },
		tcp: { host: true, port: true },
		https: { url: true, expectStatus: "optional" },
		dns: { host: "optional", query: true },
		builtin: { builtin: true },
	})[kind] as Partial<
		Record<
			"host" | "port" | "url" | "query" | "builtin" | "expectStatus",
			true | "optional"
		>
	>;

/** The editable part of a target. Fields that do not belong to the kind must be null. */
export const TargetInput = z
	.strictObject({
		name: TargetName,
		kind: TargetKind,
		group: TargetGroup,
		/** icmp and tcp: what to reach. dns: the resolver to ask (null: the host's own resolver). */
		host: ProbeHost.nullable().default(null),
		/** tcp only. */
		port: z.number().int().min(1).max(65535).nullable().default(null),
		/** https only. */
		url: z.string().trim().max(2048).nullable().default(null),
		/** https only: the one status that counts as up (204 for a captive-portal check). Null: any answer below 500. */
		expectStatus: z.number().int().min(100).max(599).nullable().default(null),
		/** dns only: the name to look up. */
		query: ProbeHost.nullable().default(null),
		/** builtin only. */
		builtin: BuiltinKey.nullable().default(null),
		intervalSec: z.number().int().min(5).max(3600).default(30),
		timeoutMs: z.number().int().min(500).max(30_000).default(3000),
		/** Consecutive failures before the target counts as down. */
		threshold: z.number().int().min(1).max(10).default(3),
		enabled: z.boolean().default(true),
	})
	.superRefine((value, ctx) => {
		const wanted = fieldsOf(value.kind);
		const add = (path: string, message: string) =>
			ctx.addIssue({ code: "custom", path: [path], message });
		for (const field of [
			"host",
			"port",
			"url",
			"query",
			"builtin",
			"expectStatus",
		] as const) {
			const want = wanted[field];
			if (value[field] === null && want === true)
				add(field, "This is needed for this kind of target");
			if (value[field] !== null && want === undefined)
				add(field, "This does not belong to this kind of target");
		}
		if (value.kind === "https" && value.url !== null) {
			const problem = checkProbeUrl(value.url);
			if (problem) add("url", problem);
		}
		if (value.kind === "builtin" && value.group === "internet")
			add("group", "A built-in check cannot vote on the internet");
		if (value.timeoutMs >= value.intervalSec * 1000)
			add("timeoutMs", "The timeout must be shorter than the interval");
	});
export type TargetInput = z.input<typeof TargetInput>;
export type TargetValue = z.output<typeof TargetInput>;

export const ConnectivityTarget = z.object({
	id: z.string().min(1).max(40),
	position: z.number().int().nonnegative(),
	name: z.string(),
	kind: TargetKind,
	group: TargetGroup,
	host: z.string().nullable(),
	port: z.number().int().nullable(),
	url: z.string().nullable(),
	expectStatus: z.number().int().nullable(),
	query: z.string().nullable(),
	builtin: BuiltinKey.nullable(),
	intervalSec: z.number().int(),
	timeoutMs: z.number().int(),
	threshold: z.number().int(),
	enabled: z.boolean(),
	/** One of the targets neo ships with (it can be edited or removed, and put back). */
	isDefault: z.boolean(),
});
export type ConnectivityTarget = z.infer<typeof ConnectivityTarget>;

export const ConnectivitySettings = z.strictObject({
	quorum: z.number().int().min(1).max(MAX_TARGETS).default(DEFAULT_QUORUM),
});
export type ConnectivitySettings = z.infer<typeof ConnectivitySettings>;

/** `off`: the check does not apply here (no tunnel, no Tailscale, no NAS share); it is shown muted and never an outage. */
export const TargetState = z.enum(["unknown", "up", "down", "off"]);
export type TargetState = z.infer<typeof TargetState>;

export const UptimeWindows = z.object({
	h24: z.number().min(0).max(1).nullable(),
	d7: z.number().min(0).max(1).nullable(),
	d30: z.number().min(0).max(1).nullable(),
});
export type UptimeWindows = z.infer<typeof UptimeWindows>;

export const TargetStatus = z.object({
	id: z.string(),
	name: z.string(),
	kind: TargetKind,
	group: TargetGroup,
	builtin: BuiltinKey.nullable(),
	enabled: z.boolean(),
	state: TargetState,
	/** Epoch ms of the last change of `state`. */
	since: z.number().int().nullable(),
	latencyMs: z.number().nullable(),
	/** `tcp` when a ping target was answered by TCP connects because neo cannot send ICMP. */
	via: z.enum(["icmp", "tcp"]).nullable(),
	/** A short plain line: why it is down, or what it is. */
	detail: z.string().max(300).nullable(),
	checkedAt: z.number().int().nullable(),
	failures: z.number().int().nonnegative(),
	uptime: UptimeWindows,
	/** Latency over the last 24 h, to the width of a histogram bin. */
	p50Ms: z.number().nullable(),
	p95Ms: z.number().nullable(),
});
export type TargetStatus = z.infer<typeof TargetStatus>;

export const InternetState = z.enum(["up", "down", "unknown"]);
export type InternetState = z.infer<typeof InternetState>;

export const ConnectivityStatus = z.object({
	internet: z.object({
		state: InternetState,
		since: z.number().int().nullable(),
		quorum: z.number().int(),
		up: z.number().int(),
		total: z.number().int(),
		uptime: UptimeWindows,
	}),
	targets: z.array(TargetStatus),
	/** Epoch ms of the last finished probe, null before the first one. */
	checkedAt: z.number().int().nullable(),
});
export type ConnectivityStatus = z.infer<typeof ConnectivityStatus>;

export const OutageRecord = z.object({
	id: z.string(),
	/** `internet`, or the id of the target. */
	scope: z.string(),
	scopeName: z.string(),
	startedAt: z.number().int(),
	/** Null while it goes on. */
	endedAt: z.number().int().nullable(),
	durationMs: z.number().int().nonnegative(),
	/** Which targets were down at some time during it. */
	targets: z.array(z.object({ id: z.string(), name: z.string() })),
	/** `The monitor stopped` when neo restarted during it. */
	note: z.string().nullable(),
});
export type OutageRecord = z.infer<typeof OutageRecord>;

export const HistoryRange = z.enum(["1h", "24h", "7d", "30d"]);
export type HistoryRange = z.infer<typeof HistoryRange>;

export const HistoryPoint = z.object({
	t: z.number().int(),
	/** Share of probes that answered in this point (0 or 1 for a single probe). */
	okRatio: z.number().min(0).max(1),
	p50Ms: z.number().nullable(),
	p95Ms: z.number().nullable(),
	maxMs: z.number().nullable(),
});
export type HistoryPoint = z.infer<typeof HistoryPoint>;

export const TargetHistory = z.object({
	range: HistoryRange,
	points: z.array(HistoryPoint),
});
export type TargetHistory = z.infer<typeof TargetHistory>;

// ---- latency histogram (percentiles that can be merged over any range) ----

/** Upper edges of the latency bins in ms; one more bin holds everything slower than the last edge. */
export const HIST_EDGES = [
	1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 70, 100, 150, 200, 300, 500, 700, 1000,
	1500, 2000, 3000, 5000, 7000, 10_000,
] as const;
export const HIST_BINS = HIST_EDGES.length + 1;

export const emptyHistogram = (): number[] => new Array(HIST_BINS).fill(0);

export function histogramIndex(ms: number): number {
	const i = HIST_EDGES.findIndex((edge) => ms <= edge);
	return i === -1 ? HIST_EDGES.length : i;
}

export function addToHistogram(hist: number[], other: readonly number[]): void {
	for (let i = 0; i < HIST_BINS; i += 1)
		hist[i] = (hist[i] ?? 0) + (other[i] ?? 0);
}

/** The latency at quantile `q` (0..1): the upper edge of the bin it falls in. Null for an empty histogram. */
export function percentileOf(
	hist: readonly number[],
	q: number,
): number | null {
	const total = hist.reduce((sum, n) => sum + n, 0);
	if (total === 0) return null;
	const wanted = Math.max(1, Math.ceil(q * total));
	let seen = 0;
	for (let i = 0; i < HIST_BINS; i += 1) {
		seen += hist[i] ?? 0;
		if (seen >= wanted)
			return i < HIST_EDGES.length
				? (HIST_EDGES[i] as number)
				: (HIST_EDGES[HIST_EDGES.length - 1] as number);
	}
	return null;
}

// ---- the targets neo ships with ----

export interface DefaultTarget {
	/** Stable id: a default is put back under the same id. */
	id: string;
	input: TargetInput;
}

const base = { intervalSec: 30, timeoutMs: 3000, threshold: 3, enabled: true };

/** Spec defaults: the router, the DNS resolver, three public resolvers, an HTTPS URL, the tunnel, Tailscale and the NAS. */
export const DEFAULT_TARGETS: readonly DefaultTarget[] = [
	{
		id: "default-gateway",
		input: {
			...base,
			name: "Router",
			kind: "builtin",
			group: "network",
			builtin: "gateway",
		},
	},
	{
		id: "default-dns",
		input: {
			...base,
			name: "DNS resolver",
			kind: "dns",
			group: "network",
			host: null,
			query: "example.com",
		},
	},
	{
		id: "default-cloudflare",
		input: {
			...base,
			name: "Cloudflare 1.1.1.1",
			kind: "icmp",
			group: "internet",
			host: "1.1.1.1",
		},
	},
	{
		id: "default-google",
		input: {
			...base,
			name: "Google 8.8.8.8",
			kind: "icmp",
			group: "internet",
			host: "8.8.8.8",
		},
	},
	{
		id: "default-quad9",
		input: {
			...base,
			name: "Quad9 9.9.9.9",
			kind: "icmp",
			group: "internet",
			host: "9.9.9.9",
		},
	},
	{
		id: "default-https",
		input: {
			...base,
			name: "Web check",
			kind: "https",
			group: "network",
			url: "https://cp.cloudflare.com/generate_204",
			// a captive portal answers 200 or 302 for this address: only the real 204 counts
			expectStatus: 204,
		},
	},
	{
		id: "default-tunnel",
		input: {
			...base,
			name: "Cloudflare tunnel",
			kind: "builtin",
			group: "service",
			builtin: "tunnel",
		},
	},
	{
		id: "default-tailscale",
		input: {
			...base,
			name: "Tailscale",
			kind: "builtin",
			group: "service",
			builtin: "tailscale",
		},
	},
	{
		id: "default-nas",
		input: {
			...base,
			name: "NAS",
			kind: "builtin",
			group: "service",
			builtin: "nas",
		},
	},
];
