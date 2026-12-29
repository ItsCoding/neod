import { z } from "zod";
import type { JobKind } from "./jobs.js";
import { EpochMs } from "./terminal.js";

// Power & services (Settings): what a restart or switch-off of a computer means for the jobs of neod, which services the page
// shows and restarts, which units of root must not be cut, and what `ops.facts` tells about a computer. Used by the server, the
// agent of a second box, the root helper and the page. The journal's shapes are in ./journal.ts.

// ---- jobs and a stop of the host ----

/**
 * What a stop of the host (restart, switch-off, the restart of auto-update) does with a running job.
 *
 * - `forbid`: the host is not stopped while it runs. Cut in the middle it leaves something half done.
 * - `stop-first`: neod cancels it properly and waits for its end; it runs again another time.
 * - `cut`: it ends with the host and nothing is lost but its work so far.
 */
export type HostStopEffect = "forbid" | "stop-first" | "cut";

/** Every kind is here, or the build fails. The one table for the restart, the switch-off and auto-update. */
export const HOST_STOP_EFFECT: Record<JobKind, HostStopEffect> = {
	// machines
	"machine.create": "forbid",
	"machine.move": "forbid",
	"machine.moveback": "forbid",
	"machine.disk-move": "forbid",
	"maintenance.vm.upgrade": "forbid",
	"vm.export.remove": "forbid",
	"iso.upload": "cut",
	"iso.download": "cut",
	"disk.export": "stop-first",
	"image.from-disk": "stop-first",

	// restores: half of the old and half of the new
	"vm.restore": "forbid",
	"volume.restore": "forbid",
	"dump.restore": "forbid",
	"folder.restore": "forbid",
	"files.restore": "forbid",
	"server.restore": "forbid",
	"neo.restore": "forbid",

	// backups
	"vm.backup": "stop-first",
	"vm.backup.folder": "stop-first",
	"vm.backup.verify": "stop-first",
	"volume.backup": "stop-first",
	"folder.backup": "stop-first",
	"server.backup": "stop-first",
	"neo.backup": "stop-first",
	// these delete in a repository
	"vm.backup.prune": "forbid",
	"backup.maintain": "forbid",

	// stacks and Docker
	"stack.deploy": "forbid",
	"stack.action": "forbid",
	"stack.delete": "forbid",
	"stack.apply": "forbid",
	"stack.data-move": "forbid",
	"stack.data-delete": "forbid",
	"docker.images-move": "forbid",
	"app.archive": "forbid",
	"image.build": "stop-first",
	"image.pull": "cut",
	// a pull; the stacks it is for are deployed by jobs of their own
	"image.update": "cut",

	// disks and the system
	"disk.attach": "forbid",
	"system-move.erase": "forbid",
	"preboot.refresh": "forbid",
	"autoupdate.run": "forbid",

	// data on its way to another place
	"memory.move": "forbid",
	"icloud.move": "forbid",
	"takeout.move": "forbid",
	"takeout.apply": "forbid",
	"takeout.undo": "forbid",
	"takeout.close": "forbid",
	// puts photos together in Immich, and takes that back
	"takeout.duplicates": "forbid",
	"media.tidy": "forbid",
	"icloud.sync": "stop-first",
	"takeout.import": "stop-first",
	"media.tv-version": "stop-first",

	// looks, lists and reports
	"catalog.refresh": "cut",
	"catalog.folder": "cut",
	"vuln.scan": "cut",
	"vuln.db.update": "cut",
	"vuln.image.check": "cut",
	"changelog.run": "cut",
	"geoip.update": "cut",
	"disk.scan": "cut",
	"media.scan": "cut",
	"icloud.test": "cut",
	"icloud.folder": "cut",
	"takeout.folder": "cut",
	"takeout.survey": "cut",
	"takeout.audit": "cut",
	"takeout.plan": "cut",
};

/** A kind this release does not know (a job of a newer one, on a box) is never cut. */
export const hostStopEffect = (kind: string): HostStopEffect =>
	Object.hasOwn(HOST_STOP_EFFECT, kind)
		? HOST_STOP_EFFECT[kind as JobKind]
		: "forbid";

/** The jobs of a list by what a stop of the host does with them, each in the order given. */
export function hostStopOf<T extends { kind: string }>(
	jobs: readonly T[],
): { forbid: T[]; stopFirst: T[]; cut: T[] } {
	const by = (effect: HostStopEffect) =>
		jobs.filter((job) => hostStopEffect(job.kind) === effect);
	return {
		forbid: by("forbid"),
		stopFirst: by("stop-first"),
		cut: by("cut"),
	};
}

/** The owner knows what they cut when they restart; at night nobody asked for a download of an hour to begin again. */
const LONG_PULLS: ReadonlySet<string> = new Set<JobKind>([
	"image.pull",
	"image.update",
]);

/**
 * Whether auto-update puts its restart off for this job: it cancels nothing by itself, so it waits for `stop-first` too. Its
 * own run is the one that asks.
 */
export const holdsAutomaticRestart = (kind: string): boolean =>
	kind !== "autoupdate.run" &&
	(hostStopEffect(kind) !== "cut" || LONG_PULLS.has(kind));

// ---- services ----

/** `panel`: the server neod runs on. `worker`: a second box. */
export const OpsRole = z.enum(["panel", "worker"]);
export type OpsRole = z.infer<typeof OpsRole>;

export interface OpsServiceRow {
	id: string;
	label: string;
	hint: string;
	roles: readonly OpsRole[];
	/** The units its state is read from; none for the connection to a box. */
	units: readonly string[];
	/**
	 * Who restarts it: `helper` (the operation `service.restart`), `neod` (`host.neod.restart`, after a look at what it would cut),
	 * `unit-control` (as the Cloudflare page does), or nobody.
	 */
	restart: "helper" | "neod" | "unit-control" | null;
	/** What `service.restart` restarts, where that is not all of `units`. */
	restartUnits?: readonly string[];
}

/** The rows of "Services". The only list: the page, the reading of the states and the root helper's table come from it. */
export const OPS_SERVICES = [
	{
		id: "neo",
		label: "neod",
		hint: "This panel and everything in it",
		roles: ["panel"],
		units: ["neo.service", "neo-power.service"],
		restart: "neod",
	},
	{
		id: "helper",
		label: "Root helper",
		hint: "Does the few things that need root",
		roles: ["panel", "worker"],
		units: ["neo-helper.socket", "neo-helper.service"],
		restart: "helper",
		// the socket stays: a request that comes meanwhile waits in it
		restartUnits: ["neo-helper.service"],
	},
	{
		id: "caddy",
		label: "HTTPS gateway (Caddy)",
		hint: "Your HTTPS names and app addresses",
		roles: ["panel"],
		units: ["neo-caddy.service"],
		restart: "helper",
	},
	{
		id: "dns-lan",
		label: "Local names, home network (dnsmasq)",
		hint: "Answers your names on the home network",
		roles: ["panel"],
		units: ["neo-dns-lan.service"],
		restart: "helper",
	},
	{
		id: "dns-ts",
		label: "Local names, Tailscale (dnsmasq)",
		hint: "Answers your names on the tailnet",
		roles: ["panel"],
		units: ["neo-dns-ts.service"],
		restart: "helper",
	},
	{
		id: "cloudflared",
		label: "Cloudflare tunnel (cloudflared)",
		hint: "Your public addresses",
		roles: ["panel"],
		units: ["neo-cloudflared.service"],
		restart: "unit-control",
	},
	{
		id: "tailscaled",
		label: "Tailscale",
		hint: "Remote access over your tailnet",
		roles: ["panel", "worker"],
		units: ["tailscaled.service"],
		restart: "helper",
	},
	{
		id: "files",
		label: "Files",
		hint: "Reads and writes files for the Files app",
		roles: ["panel"],
		units: ["neo-files-host.socket", "neo-files-roots.socket"],
		restart: "helper",
	},
	{
		id: "drop",
		label: "Drop",
		hint: "Keeps Drop's files and answers its links",
		roles: ["panel"],
		units: ["neo-drop-files.service", "neo-drop-public.socket"],
		restart: "helper",
	},
	{
		id: "signin-public",
		label: "Sign-in page of your apps",
		hint: "Where people you invited sign in",
		roles: ["panel"],
		units: ["neo-signin-public.socket"],
		restart: "helper",
	},
	{
		id: "memory",
		label: "Memory search",
		hint: "The search index of Memory",
		roles: ["panel"],
		units: ["neo-memory.socket"],
		restart: "helper",
	},
	{
		id: "link",
		label: "Connection",
		hint: "neod reaches this box over ssh",
		roles: ["worker"],
		units: [],
		restart: null,
	},
	{
		id: "docker",
		label: "Docker",
		hint: "Runs your apps",
		roles: ["panel", "worker"],
		units: ["docker.socket", "docker.service"],
		restart: null,
	},
	{
		id: "libvirt",
		label: "Virtualisation (libvirt)",
		hint: "Runs your machines",
		roles: ["panel", "worker"],
		// it ends by itself after two idle minutes and waits in its socket
		units: ["libvirtd.socket", "libvirtd.service"],
		restart: null,
	},
	{
		id: "docker-firewall",
		label: "Docker's firewall rules",
		hint: "Keeps the ports of containers off networks you did not choose",
		roles: ["panel", "worker"],
		units: ["neo-docker-firewall.service"],
		restart: null,
	},
] as const satisfies readonly OpsServiceRow[];

type Row = (typeof OPS_SERVICES)[number];
export type OpsServiceId = Row["id"];
export const OpsServiceId = z.enum(
	OPS_SERVICES.map((row) => row.id) as [OpsServiceId, ...OpsServiceId[]],
);

/** The services the root helper restarts, by the row's id: no unit name is ever sent. */
export type HelperServiceId = Extract<Row, { restart: "helper" }>["id"];
export const HelperServiceId = z.enum(
	OPS_SERVICES.filter((row) => row.restart === "helper").map(
		(row) => row.id,
	) as [HelperServiceId, ...HelperServiceId[]],
);

export const opsServicesOf = (role: OpsRole): readonly OpsServiceRow[] =>
	(OPS_SERVICES as readonly OpsServiceRow[]).filter((row) =>
		row.roles.includes(role),
	);

/** The units `service.restart` restarts for an id on a computer of this role; null where that role has no such row. */
export function restartUnitsOf(
	id: HelperServiceId,
	role: OpsRole,
): readonly string[] | null {
	const row = opsServicesOf(role).find((r) => r.id === id);
	if (row?.restart !== "helper") return null;
	return row.restartUnits ?? row.units;
}

export const ServiceRestartArgs = z.strictObject({ service: HelperServiceId });
export const ServiceRestartResult = z.strictObject({
	ok: z.literal(true),
	/** When it was asked for (epoch ms, the clock of that computer). The restart itself comes about two seconds later. */
	at: EpochMs,
});

/** From the helper's answer to the restart: the answer gets out before the connection that carries it is cut. */
export const SERVICE_RESTART_DELAY_S = 2;

// ---- units of root that must not be cut ----

/**
 * - `host`: installs, restores, renames or restarts something of the system. No service is restarted beside it.
 * - `work`: works on a disk, on Docker's store or on the unlock environment, or tests the hardware. The host and the root helper
 *   are not stopped; the other services do not matter to it.
 */
export type RootRunScope = "host" | "work";

interface RootRunRule {
	/** A unit name, or its beginning when `*` ends it. Only `systemctl show` ever gets it. */
	unit: string;
	scope: RootRunScope;
	/** What runs, as the refusal says it. */
	text: string;
}

const APT = "An update run is in progress";
const DEBIAN = "Debian is installing its daily updates";
const UPDATE = "neod is being updated";
const RESTART = "A restart of a service is about to happen";
const UNLOCK = "The unlock environment is being rebuilt";

/**
 * Not here on purpose: `neo-preboot-grubenv-*` and `neo-smart-*` (short reads that change nothing), `neo-data-disk-open@*` and
 * `srv-disks-*` (up for as long as a data disk is connected), `neo-preboot-reencrypt` (made to be cut and to go on after a
 * restart) and `neo-job-*` (jobs of neod, judged by `HOST_STOP_EFFECT`). Nor `packagekit` and `unattended-upgrades`, which are up
 * while they do nothing: what they install holds dpkg's lock, and the root helper looks at that as well (helper/dpkg-lock.ts).
 */
export const ROOT_RUN_RULES: readonly RootRunRule[] = [
	...[
		"check",
		"upgrade",
		"simulate",
		"security-on",
		"security-off",
		"upgrade-list",
		"needrestart",
		"restart-services",
	].map(
		(name): RootRunRule => ({
			unit: `neo-apt-${name}.service`,
			scope: "host",
			text: APT,
		}),
	),
	// Debian's own daily runs: the lists, then the security updates, outside neod's units
	{ unit: "apt-daily.service", scope: "host", text: DEBIAN },
	{ unit: "apt-daily-upgrade.service", scope: "host", text: DEBIAN },
	{ unit: "neo-update.service", scope: "host", text: UPDATE },
	// finishes an update that a restart of the host cut; a box answers while it runs
	{ unit: "neo-update-recover.service", scope: "host", text: UPDATE },
	{
		unit: "neo-self-restore.service",
		scope: "host",
		text: "A restore of neod is running",
	},
	{
		unit: "neo-net-apply.service",
		scope: "host",
		text: "The network settings are being changed",
	},
	{
		unit: "neod-rename-*",
		scope: "host",
		text: "This server is being renamed",
	},
	{ unit: "neod-restart-*", scope: "host", text: RESTART },
	{ unit: "neo-ops-restart.timer", scope: "host", text: RESTART },
	{ unit: "neo-ops-restart.service", scope: "host", text: RESTART },
	{
		unit: "neo-hwcheck.service",
		scope: "work",
		text: "A hardware check is running",
	},
	{ unit: "neo-drive-*", scope: "work", text: "A drive is being worked on" },
	{
		unit: "neo-erase-*",
		scope: "work",
		text: "The old system disk is being erased",
	},
	{
		unit: "neo-docker-store-*",
		scope: "work",
		text: "Docker's images are being moved",
	},
	// the installed unit, and the one the panel starts
	{ unit: "neo-preboot-refresh.service", scope: "work", text: UNLOCK },
	{ unit: "neo-preboot-refresh-*", scope: "work", text: UNLOCK },
	{
		unit: "neo-preboot-inplace-finish.service",
		scope: "work",
		text: "The boot partition is being changed",
	},
];

export const ROOT_RUN_PROPERTIES = ["Id", "ActiveState", "SubState"] as const;

/** `systemctl show` of several units: blocks with an empty line between them, by `Id`. */
export function parseUnitBlocks(
	text: string,
): Map<string, Record<string, string>> {
	const out = new Map<string, Record<string, string>>();
	for (const part of text.split(/\n[ \t]*\n/)) {
		const block: Record<string, string> = {};
		for (const line of part.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) block[line.slice(0, at)] = line.slice(at + 1);
		}
		if (block.Id) out.set(block.Id, block);
	}
	return out;
}

export interface RootRun {
	unit: string;
	scope: RootRunScope;
	text: string;
}

const matches = (rule: RootRunRule, unit: string): boolean =>
	rule.unit.endsWith("*")
		? unit.startsWith(rule.unit.slice(0, -1))
		: unit === rule.unit;

/** At rest: `exited` is an `active` unit whose program is over (the apt units stay that way). A timer that waits is not. */
const atRest = (active: string, sub: string | undefined): boolean =>
	active === "inactive" ||
	active === "failed" ||
	(active === "active" && sub === "exited");

/**
 * What of `ROOT_RUN_RULES` runs, by the answer of `systemctl show` for all of them. Null when the answer is none: systemd names
 * every unit it is asked for by its full name, also one that does not exist, so a missing block or state means not knowing.
 */
export function rootRunsOf(show: string): RootRun[] | null {
	const blocks = parseUnitBlocks(show);
	for (const rule of ROOT_RUN_RULES)
		if (!rule.unit.endsWith("*") && !blocks.has(rule.unit)) return null;
	const runs: RootRun[] = [];
	for (const [unit, block] of blocks) {
		const rule = ROOT_RUN_RULES.find((r) => matches(r, unit));
		if (!rule) continue;
		if (!block.ActiveState) return null;
		if (!atRest(block.ActiveState, block.SubState))
			runs.push({ unit, scope: rule.scope, text: rule.text });
	}
	return runs;
}

// ---- what a computer says about itself ----

const Word = z.string().max(40);
const Count = z.number().int().nonnegative();

/** One unit of a row, as `systemctl show` has it. */
export const OpsUnitFact = z.strictObject({
	unit: z.string().max(100),
	/** `loaded`; anything else: the unit is not installed here. */
	load: Word,
	active: Word,
	sub: Word,
	result: Word,
	/** `enabled`, `disabled`, `static`; empty for a unit without a file. */
	enabled: Word,
	/** Restarts by systemd itself since the unit was started. */
	restarts: Count.nullable(),
	exitStatus: z.number().int().nullable(),
	activeSince: EpochMs.nullable(),
	changedAt: EpochMs.nullable(),
	memoryBytes: Count.nullable(),
});
export type OpsUnitFact = z.infer<typeof OpsUnitFact>;

/** `ops.facts`: read without root, on each computer by itself. Null always means that it is not known. */
export const OpsFacts = z.strictObject({
	at: EpochMs,
	/** Another one after every start of the host. */
	bootId: z
		.string()
		.regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
		.nullable(),
	startedAt: EpochMs.nullable(),
	/** It is a virtual machine: its hypervisor switches it on, not a button. */
	virtual: z.boolean().nullable(),
	/** The units of the rows of its role. */
	units: z.array(OpsUnitFact).max(40).nullable(),
	/** What of root runs now (`ROOT_RUN_RULES`). Only to tell the owner early: the root helper looks for itself. */
	runs: z
		.array(
			z.strictObject({
				unit: z.string().max(200),
				scope: z.enum(["host", "work"]),
				text: z.string().max(100),
			}),
		)
		.max(50)
		.nullable(),
	/** Open terminals in tmux, whoever opened them. They end with the host. */
	terminals: Count.nullable(),
	/** The system disk asks for a password at the start. */
	rootEncrypted: z.boolean().nullable(),
});
export type OpsFacts = z.infer<typeof OpsFacts>;
