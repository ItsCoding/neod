import type { AppId, Kind } from "./policy.js";
import { needsFull } from "./reads.js";
import { terminalAppOfName } from "./terminal-target.js";

/**
 * Where every way into the panel belongs: each tRPC procedure and each HTTP/WebSocket route maps to one app of the policy, to
 * several (any one of them allowing is enough: the lists every terminal user needs), or is open. This is data, and the tests
 * walk every procedure and route of the real app: one that is not here fails the test, and at run time an unmapped procedure
 * or `/api` route is refused (`appOfProcedure` throws), never allowed.
 */
export type Mapped = AppId | readonly AppId[] | "open";

/** What a call may ask about the terminal sessions it names (the registry, injected so this file stays data). */
export interface TerminalLookup {
	/** The target of a session (`host` or a machine name), or undefined when there is no such session. */
	targetOf(sessionId: string): string | undefined;
}

// Longest prefix wins. A rule `a.b` covers `a.b` and `a.b.*`.
const PROCEDURES: ReadonlyArray<readonly [string, Mapped]> = [
	// Always open: signing in, whether a second factor is on, health, plain facts the whole UI reads, the desktop's layout and
	// preferences. The open entries are exact, so a procedure added to `host` or `features` later is refused until it is mapped.
	// Turning the second factor on, confirming it or turning it off is a security setting: it follows the Settings row, or a network
	// the policy distrusts could enrol its own authenticator and then unlock the apps that need a code.
	["auth", "open"],
	// The one thing under `auth` that is a setting: a view only network does not change the password.
	["auth.changePassword", "settings"],
	// Approving a new browser (`routers/approvals.ts`): seeing and refusing from every network. Approving is left out of
	// "Changes need your LAN" on purpose, and judged by `mayApproveFrom` instead (home network and Tailscale). The rest of
	// the feature (the list of approvals, the note) is a matter of Settings.
	["approvals", "settings"],
	["approvals.waiting", "open"],
	["approvals.watch", "open"],
	["approvals.refuse", "open"],
	["approvals.approve", "open"],
	["totp", "settings"],
	["totp.status", "open"],
	["passkeys", "settings"],
	["health", "open"],
	["host.info", "open"],
	// Settings > Date, time & name: the rest of `host` is a setting of the server.
	["host.time", "settings"],
	["host.timezones", "settings"],
	["host.timezone", "settings"],
	["host.ntp", "settings"],
	["host.name", "settings"],
	["features.list", "open"],
	["desktop.prefs", "open"],
	["home.layout", "open"],
	// The text of a note on the Overview's Notes tile is a read of Notes: the same access as the Notes app.
	["home.noteText", "notes"],
	["access.mine", "open"],
	["access.watch", "open"],
	["access.policy", "settings"],
	["access.save", "settings"],

	// Desktop: the launcher's apps and service grants; changing who may open a route or routing a device is publishing.
	["desktop.apps", "publishing"],
	["desktop.apps.list", "serviceApps"],
	["desktop.sources", "publishing"],
	["desktop.services", "serviceApps"],
	["desktop.services.setAuth", "publishing"],

	// Shells: terminal calls are resolved by target in `appOfProcedure`; these are the rest.
	["machines.console", "shells"],
	["machines.terminal", "shells"],
	["vscode", "shells"],
	// Saved ssh servers (Terminal > Servers): a shell on another computer, so the shells' row. The queries view, the rest change.
	["sshServers", "shells"],

	// Publishing and names.
	["network", "publishing"],
	["cloudflare", "publishing"],
	["machines.hostnames", "publishing"],
	["machines.webAddress", "publishing"],
	["stacks.publishing", "publishing"],

	// Docker.
	["stacks", "docker"],
	["docker", "docker"],
	["imageProjects", "docker"],
	// The App Store installs stacks: whoever may use Docker may use it.
	["catalog", "docker"],
	// The app builder: create, release and undo are Docker. The two calls the file tools make on an app's scope are not: a view
	// of the files must not need Docker, and `touch` (the idle timer of an app) is judged the same way, so that a network on which neither is shown cannot hold an app back from the offload.
	["apps", "docker"],
	["apps.ensureLocal", ["docker", "files"]],
	["apps.touch", ["docker", "files"]],

	// Virtual machines.
	["machines", "machines"],
	["iso", "machines"],

	// Files, Notes, Drop, Media, Assistant.
	["files", "files"],
	["notes", "notes"],
	["drop", "drop"],
	["media", "media"],
	["assistant", "assistant"],

	// Activity.
	["activity", "activity"],
	["attention", "activity"],
	["connectivity", "network"],
	["disk", "activity"],
	// What the owner does to a drive (mount, unmount, eject, format, partition) is a storage change, judged like the Storage mounts:
	// not by the Activity row, which until Disk > Drives only meant starting or stopping a disk scan. The longest prefix wins, so
	// `disk.drives` (the read-only list) stays with the Disk app.
	["disk.drive", "settings"],
	// Erasing the old system disk after a move is a change of a drive too.
	["disk.systemMove", "settings"],
	// Data disks: which disks neod connects and keeps things on.
	["disk.data", "settings"],
	// Which disk Docker's images are on.
	["disk.docker", "settings"],
	["jobs", "activity"],
	// Cancelling goes by the level of the job's own app, which only the procedure knows (`access/jobs.ts`).
	["jobs.cancel", "open"],
	["metrics", "activity"],
	["lan", "network"],
	["netflows", "network"],
	["processes", "activity"],
	["speedtest", "network"],

	// The owner's own colours: picked from where a box (Settings), a machine or a saved server (shells) gets its colour.
	["look", ["settings", "machines", "shells"]],

	// Settings and system.
	["settings", "settings"],
	["apiTokens", "settings"],
	["memory", "memory"],
	["appLogin", "settings"],
	["devices", "settings"],
	["sshKeys", "settings"],
	["knownHosts", "settings"],
	["guests", "settings"],
	["signInProvider", "settings"],
	["updates", "settings"],
	["autoUpdate", "settings"],
	// Settings > Power & services and Logs & audit
	["ops", "settings"],
	["neoUpdate", "settings"],
	["maintenance", "settings"],
	["backups", "settings"],
	["notifications", "settings"],
	// An approved device says which subscription is its own: it opens nothing and is needed from a view only network too.
	["notifications.claim", "open"],
	["storage", "settings"],
	// Settings > Boxes: the second servers of this panel (adding, removing, rebooting and switching off are critical calls)
	["boxes", "settings"],
	// the hardware check of a box (starting one is a critical call)
	["hwcheck", "settings"],
	["statelock", "settings"],
	["encryption", "settings"],
	// the owner's list of plugin commands the chat view may run in Claude Code (Settings, with the critical confirmation)
	["claudeBridge", "settings"],
];

const BOTH_TERMINALS = ["hostTerminal", "shells"] as const;

const terminalApp = (target: unknown): AppId =>
	// A target that is not a plain name (or no target) is treated as the host: the stricter reading. The rest is the one rule of
	// `terminalAppOfName` (the host and a box are the host terminal's); a container id answers `shells` here and `trpc.ts` asks
	// Docker again for it.
	typeof target === "string"
		? (terminalAppOfName(target) ?? "shells")
		: "hostTerminal";

const idOf = (input: unknown): unknown =>
	typeof input === "object" && input !== null
		? (input as Record<string, unknown>).id
		: undefined;

/**
 * The app of a tRPC procedure (`path` like `stacks.publishing.get`). `input` is the raw input and `terminals` finds the target
 * of a named session: together they tell the host's terminal from a machine's. Throws on a path that is not mapped.
 */
export function appOfProcedure(
	path: string,
	input?: unknown,
	terminals?: TerminalLookup,
): Mapped {
	if (path.startsWith("terminal."))
		return terminalProcedure(path, input, terminals);
	let best: readonly [string, Mapped] | undefined;
	for (const rule of PROCEDURES) {
		const [prefix] = rule;
		if (path !== prefix && !path.startsWith(`${prefix}.`)) continue;
		if (!best || prefix.length > best[0].length) best = rule;
	}
	if (!best) throw new Error(`no access mapping for procedure ${path}`);
	return best[1];
}

function terminalProcedure(
	path: string,
	input: unknown,
	terminals: TerminalLookup | undefined,
): Mapped {
	switch (path) {
		// What every terminal user reads: lists, the live feed, the targets, the preferences.
		case "terminal.targets.list":
		case "terminal.sessions.list":
		case "terminal.sessions.watch":
		case "terminal.sessions.gone":
		case "terminal.events":
		case "terminal.settings.get":
		case "terminal.settings.set":
		case "terminal.settings.quickStarts.add":
		case "terminal.settings.quickStarts.rename":
		case "terminal.settings.quickStarts.remove":
			return BOTH_TERMINALS;
		case "terminal.sessions.create":
		case "terminal.sessions.clearEnded":
		case "terminal.sessions.rename":
		case "terminal.sessions.kill":
		case "terminal.sessions.remove":
		case "terminal.sessions.detach":
		case "terminal.sessions.push":
		case "terminal.history":
		case "terminal.clipboard.list":
		case "terminal.clipboard.clear":
		case "terminal.claude.probe":
		case "terminal.claude.watch":
		case "terminal.claude.lane":
		case "terminal.claude.history":
		case "terminal.claude.full":
		case "terminal.claude.image":
		case "terminal.claude.send":
		case "terminal.claude.cancel":
		case "terminal.claude.commands":
		case "terminal.claude.peek":
		case "terminal.claude.closeOverlay":
		case "terminal.claude.approvals.arm":
		case "terminal.claude.approvals.disarm":
		case "terminal.claude.approvals.watch":
		case "terminal.claude.approvals.answer":
		case "terminal.claude.plugin.status":
		case "terminal.claude.plugin.install":
		case "terminal.claude.plugin.remove":
		case "terminal.claude.plugin.reload":
			return terminalApp(terminalTargetOf(path, input, terminals));
		default:
			throw new Error(`no access mapping for procedure ${path}`);
	}
}

/**
 * The target a terminal call is judged by. Only `sessions.create` and `sessions.clearEnded` take it from the input's `target`; a call
 * that names a session by `id` takes the target that session was opened on, and ignores any `target` key in its input (the input
 * schemas strip it, so it would decide nothing but the access). An id that names no session gives undefined: judged as the host's,
 * and the call then fails with "no such session". Undefined as well for a call that is not about one target.
 */
export function terminalTargetOf(
	path: string,
	input: unknown,
	terminals: TerminalLookup | undefined,
): string | undefined {
	switch (path) {
		case "terminal.sessions.create":
		case "terminal.sessions.clearEnded":
		// the plugin calls name the machine in their input, like a new session does
		case "terminal.claude.plugin.status":
		case "terminal.claude.plugin.install":
		case "terminal.claude.plugin.remove":
		case "terminal.claude.plugin.reload": {
			const target =
				typeof input === "object" && input !== null
					? (input as Record<string, unknown>).target
					: undefined;
			return typeof target === "string" ? target : undefined;
		}
		case "terminal.sessions.rename":
		case "terminal.sessions.kill":
		case "terminal.sessions.remove":
		case "terminal.sessions.detach":
		case "terminal.sessions.push":
		case "terminal.history":
		case "terminal.clipboard.list":
		case "terminal.clipboard.clear":
		case "terminal.claude.probe":
		case "terminal.claude.watch":
		case "terminal.claude.lane":
		case "terminal.claude.history":
		case "terminal.claude.full":
		case "terminal.claude.image":
		case "terminal.claude.send":
		case "terminal.claude.cancel":
		case "terminal.claude.commands":
		case "terminal.claude.peek":
		case "terminal.claude.closeOverlay":
		case "terminal.claude.approvals.arm":
		case "terminal.claude.approvals.disarm":
		case "terminal.claude.approvals.watch":
		case "terminal.claude.approvals.answer": {
			const id = idOf(input);
			return typeof id === "string" ? terminals?.targetOf(id) : undefined;
		}
		default:
			return undefined;
	}
}

// Reads that travel as a mutation because their input is too long for a URL.
// Memory's search is a POST so that no search text is in an address; it changes nothing, nor does waking its index.
const READS_SENT_AS_CHANGES = new Set([
	"files.placeInfo",
	"memory.search",
	"memory.warm",
]);

// A receipt, sent by whoever was given something to look at: it marks only the caller's own waiting send as arrived. A
// network that may view Drop is handed what was sent to it, so it may say that it got it.
const RECEIPTS = new Set(["drop.arrived"]);

/** The kind of a tRPC call: a mutation changes, but for the reads and receipts above; a subscription or query views, except what only full access reads (`reads.ts`, kind "full") and what runs VS Code. */
export function kindOfProcedure(
	path: string,
	type: "query" | "mutation" | "subscription",
): Kind {
	if (type === "mutation")
		return READS_SENT_AS_CHANGES.has(path) || RECEIPTS.has(path)
			? "view"
			: "change";
	if (needsFull(path)) return "full";
	if (path.startsWith("vscode.")) return "change";
	return "view";
}

// Routes. Anything under these namespaces that is not listed is refused (`appOfRoute` throws); everything else is the web app's
// own static files and its client-side routes.
const ROUTES: ReadonlyArray<readonly [RegExp, AppId | "open" | "outside"]> = [
	[/^\/healthz$/, "open"],
	[/^\/trpc(\/|$)/, "open"],
	// The wallpaper is a desktop preference.
	[/^\/desktop\/wallpaper(\/|$)/, "open"],
	[/^\/mcp(\/|$)/, "open"],
	[/^\/hooks(\/|$)/, "outside"],
	[/^\/api\/drop\/inbox(\/|$)/, "outside"],
	// Memory's computers: each has its own token
	[/^\/api\/memory\/device(\/|$)/, "outside"],
	// the one-time download of Memory's export
	[/^\/api\/memory\/export(\/|$)/, "memory"],
	// the ZIP of a web chat export
	[/^\/api\/memory\/import(\/|$)/, "memory"],
	// the setup script of a new box, its release and its ready message: the adoption id and a proof are their own credential
	[/^\/api\/boxes\/setup(\/|$)/, "outside"],
	[/^\/api\/drop(\/|$)/, "drop"],
	[/^\/api\/files(\/|$)/, "files"],
	// the one-time downloads of files of a backup: the Backups app is part of Settings
	[/^\/api\/backups(\/|$)/, "settings"],
	[/^\/api\/notes(\/|$)/, "notes"],
	[/^\/ws\/notes(\/|$)/, "notes"],
	[/^\/api\/docker(\/|$)/, "docker"],
	[/^\/api\/catalog(\/|$)/, "docker"],
	[/^\/api\/desktop\/icon(\/|$)/, "serviceApps"],
	// Only the console screenshot lives here; anything else under it is judged as the console.
	[/^\/api\/machines(\/|$)/, "shells"],
	[/^\/ws\/console(\/|$)/, "shells"],
	// Resolved by the session's target at the call site; the host is the stricter default.
	[/^\/api\/terminal(\/|$)/, "hostTerminal"],
	[/^\/ws\/terminal(\/|$)/, "hostTerminal"],
	[/^\/api\/assistant(\/|$)/, "assistant"],
	[/^\/download\/export(\/|$)/, "machines"],
	[/^\/upload\/iso(\/|$)/, "machines"],
	[/^\/upload\/neo-update(\/|$)/, "settings"],
];

const GUARDED_NAMESPACE = /^\/(api|ws|download|upload)(\/|$)/;

const pathOf = (url: string): string => {
	const end = url.search(/[?#]/);
	return end === -1 ? url : url.slice(0, end);
};

/**
 * The app of an HTTP or WebSocket route, `"open"` (the middleware or the route decides), or `"outside"` (a door that has its own
 * credential: the Drop inbox token, webhooks). `/ws/terminal` and `/api/terminal/:id/paste` answer `hostTerminal` here; the caller
 * refines them by the session's target. Throws on an unlisted path in `/api`, `/ws`, `/download`, `/upload`.
 */
export function appOfRoute(
	_method: string,
	url: string,
): AppId | "open" | "outside" {
	const path = pathOf(url);
	for (const [pattern, app] of ROUTES) if (pattern.test(path)) return app;
	if (GUARDED_NAMESPACE.test(path))
		throw new Error(`no access mapping for route ${path}`);
	return "open";
}

/**
 * The kind of an HTTP or WebSocket request. A read is a view, anything else a change. The terminal and console sockets and the
 * console screenshot show or type into a shell, so they are changes however they are asked. Any other read that only full
 * access gets (`reads.ts`, by the route's registered pattern) is "full"; the notes socket's upgrade is a view (its edits
 * are checked message by message).
 */
export function kindOfRoute(method: string, url?: string): Kind {
	const reads = method === "GET" || method === "HEAD";
	if (url !== undefined) {
		const path = pathOf(url);
		if (
			/^\/ws\/(terminal|console)(\/|$)/.test(path) ||
			/^\/api\/machines(\/|$)/.test(path)
		)
			return "change";
		if (reads && needsFull(`GET ${path}`)) return "full";
	}
	return reads ? "view" : "change";
}

/**
 * Whether a route (as the router registered it: `/ws/terminal/:sessionId`, `/api/terminal/:sessionId/paste`) names a terminal session,
 * so the caller can tell the host's terminal from a machine's by the matched `params.sessionId`.
 */
export function isTerminalSessionRoute(routeUrl: string): boolean {
	return /^\/(?:ws\/terminal|api\/terminal)(\/|$)/.test(pathOf(routeUrl));
}
