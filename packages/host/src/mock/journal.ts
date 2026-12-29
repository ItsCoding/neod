import {
	type JournalBoots,
	type JournalEntry,
	type JournalPage,
	type JournalReadArgs,
	type JournalSourceId,
	journalSourcesOf,
	journalWindowProblem,
	NeoError,
	type OpsRole,
} from "@neo/shared";

// The log of the mock host: one entry every 20 seconds for two days back, and it goes on, so that a page that follows it has
// something to show. The host was started 26 hours ago. The entries are as the real helper lets them out: a secret is already a mark.

interface Line {
	/** `all`: only there. */
	source: Exclude<JournalSourceId, "neo-all">;
	unit: string | null;
	identifier: string;
	priority: number;
	message: string;
	hidden?: number;
}

const LINES: readonly Line[] = [
	{
		source: "neo",
		unit: "neo.service",
		identifier: "neo",
		priority: 6,
		message: "jobs: apt.check finished in 4.2 s",
	},
	{
		source: "ssh",
		unit: "ssh.service",
		identifier: "sshd-session",
		priority: 6,
		message:
			"Accepted publickey for user from 192.168.1.20 port 51234 ssh2: ED25519 SHA256:exampleexampleexampleexampleexampleexample0",
	},
	{
		source: "kernel",
		unit: null,
		identifier: "kernel",
		priority: 6,
		message: "usb 1-1: new high-speed USB device number 4 using xhci_hcd",
	},
	{
		source: "caddy",
		unit: "neo-caddy.service",
		identifier: "neo-caddy",
		priority: 3,
		message: "tls: failed to obtain certificate for neo.example.com: timeout",
	},
	{
		source: "helper",
		unit: "neo-helper.service",
		identifier: "neo-helper",
		priority: 6,
		message: "neo-helper op=apt.status args={} ok=true ms=31",
	},
	{
		source: "all",
		unit: "session-12.scope",
		identifier: "sudo",
		priority: 5,
		message:
			"user : TTY=pts/0 ; PWD=/home/user ; USER=root ; COMMAND=/usr/bin/smbclient //nas/share --password [hidden]",
		hidden: 1,
	},
	{
		source: "docker",
		unit: "docker.service",
		identifier: "dockerd",
		priority: 4,
		message: "image pull failed \u21b5 the registry did not answer in time",
	},
	{
		source: "tailscaled",
		unit: "tailscaled.service",
		identifier: "tailscaled",
		priority: 6,
		message: "To authenticate, visit: https://login.tailscale.com/a/[hidden]",
		hidden: 1,
	},
	{
		source: "updates",
		unit: "neo-apt-check.service",
		identifier: "systemd",
		priority: 6,
		message: "Finished neo-apt-check.service - Looks for updates.",
	},
	{
		source: "dns",
		unit: "neo-dns-lan.service",
		identifier: "dnsmasq",
		priority: 4,
		message: "no upstream server answered for 5 s",
	},
	{
		source: "vms",
		unit: "libvirtd.service",
		identifier: "libvirtd",
		priority: 6,
		message: "domain demo started",
	},
];
const NEOD: readonly JournalSourceId[] = [
	"neo",
	"helper",
	"caddy",
	"dns",
	"sharing",
	"cloudflared",
	"tailscaled",
];

const EVERY_MS = 20_000;
/** A search looks at so many entries with one request, then says how far back it came. */
const LOOKED_AT = 2000;
const KEPT_MS = 48 * 3_600_000;
const UP_MS = 26 * 3_600_000;
const LOG_ID = "1".repeat(32);
const BOOT_IDS = ["a".repeat(32), "b".repeat(32)] as const;

export function createMockJournal(
	now: () => number = Date.now,
	role: OpsRole = "panel",
) {
	const started = now() - UP_MS;
	const oldest = Math.ceil((now() - KEPT_MS) / EVERY_MS);
	const newest = () => Math.floor(now() / EVERY_MS);
	const bootOf = (at: number) => (at >= started ? 0 : 1);

	const entryOf = (n: number): JournalEntry & { source: JournalSourceId } => {
		const at = n * EVERY_MS;
		const line = LINES[n % LINES.length] as Line;
		const boot = BOOT_IDS[bootOf(at)];
		return {
			source: line.source,
			cursor: `s=${LOG_ID};i=${n.toString(16)};b=${boot};m=${n.toString(16)};t=${(at * 1000).toString(16)};x=${n.toString(16)}`,
			at,
			priority: line.priority,
			unit: line.unit,
			identifier: line.identifier,
			pid: line.identifier === "kernel" ? null : 400 + (n % LINES.length),
			boot,
			message: line.message,
			hidden: line.hidden ?? 0,
			cut: 0,
		};
	};
	const placeOf = (cursor: string) =>
		Number.parseInt(/;i=([0-9a-f]+);/.exec(cursor)?.[1] ?? "0", 16);

	return {
		boots: (): JournalBoots => ({
			boots: [
				{ offset: 0, id: BOOT_IDS[0], first: started, last: now() },
				{
					offset: -1,
					id: BOOT_IDS[1],
					first: oldest * EVERY_MS,
					last: started - 60_000,
				},
			],
		}),
		read(args: JournalReadArgs): JournalPage {
			const problem = journalWindowProblem(args, Math.floor(now() / 1000));
			if (problem) throw new NeoError("INVALID", problem);
			if (!journalSourcesOf(role).includes(args.source))
				throw new NeoError("NOT_FOUND", "This host has no such log");
			if (args.boot !== undefined && args.boot < -1)
				throw new NeoError(
					"NOT_FOUND",
					"The log does not reach back to that start",
				);
			const search = args.grep?.toLowerCase();
			const wanted = (entry: ReturnType<typeof entryOf>) =>
				(args.source === "all" ||
					entry.source === args.source ||
					(args.source === "neo-all" && NEOD.includes(entry.source))) &&
				(args.priority === 7 ||
					(entry.priority !== null && entry.priority <= args.priority)) &&
				(args.since === undefined || entry.at >= args.since * 1000) &&
				(args.until === undefined || entry.at <= args.until * 1000) &&
				(args.boot === undefined || bootOf(entry.at) === -args.boot);

			const forward = args.afterCursor !== undefined;
			const step = forward ? 1 : -1;
			const end = newest();
			let n = args.afterCursor
				? Math.max(placeOf(args.afterCursor) + 1, oldest)
				: args.beforeCursor
					? Math.min(placeOf(args.beforeCursor) - 1, end)
					: end;
			// as on a real host: the places are those of what was looked at, found or not
			const entries: JournalEntry[] = [];
			const looked: { first?: JournalEntry; last?: JournalEntry } = {};
			let count = 0;
			let more = false;
			let stopped: JournalPage["stopped"] = null;
			for (; n >= oldest && n <= end; n += step) {
				const entry = entryOf(n);
				if (!wanted(entry)) continue;
				if (entries.length === args.limit || count === LOOKED_AT) {
					more = true;
					if (entries.length < args.limit) stopped = "rows";
					break;
				}
				const { source: _source, ...shown } = entry;
				looked.first ??= shown;
				looked.last = shown;
				count += 1;
				if (!search || shown.message.toLowerCase().includes(search))
					entries.push(shown);
			}
			if (forward) entries.reverse();
			const { first, last } = looked;
			return {
				entries,
				more,
				stopped,
				lookedTo: last?.at ?? null,
				older: (forward ? first : last)?.cursor ?? args.beforeCursor ?? null,
				newer: (forward ? last : first)?.cursor ?? args.afterCursor ?? null,
				own: 0,
			};
		},
	};
}
