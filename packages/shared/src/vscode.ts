import { z } from "zod";
import { isSafeNextPath } from "./desktop.js";
import { DeviceInfo, EpochMs, SessionId } from "./terminal.js";

// "Open in VS Code" for a terminal session (docs/superpowers/specs/vscode-as-built.md): code-server on the machine of the
// session, published as an internal desktop-only gateway route; or a vscode:// link that opens the owner's own VS Code.

export const VSCODE = {
	/**
	 * The directory of the sockets neo reaches the servers by, on the host: one `<owner id>.sock` per machine, made by neo's
	 * own ssh forward. Owned by neo, group of the gateway's account, mode 2750 (install stage 75): only those two can open a
	 * socket in it. The gateway accepts a `vscode` route only for a socket of this directory.
	 */
	SOCKET_DIR: "/var/lib/neo-gateway/vscode",
	/** Where the server's own socket is, in the login user's home of its machine (a 0700 directory of that user). */
	RUN_DIR: ".local/share/neo/code-server-run",
	/** The longest a socket path can be (`sun_path` is 108 bytes with its terminator; some systems 104). */
	SOCKET_PATH_MAX: 100,
	/** No browser connection for this long stops the server (Settings > Terminal & Claude Code). */
	IDLE_DEFAULT_MINUTES: 30,
	IDLE_MIN_MINUTES: 5,
	IDLE_MAX_MINUTES: 24 * 60,
	/** How often a Desktop window renews its lease on the server (the server forgets a window after about three missed beats). */
	WINDOW_HEARTBEAT_SEC: 60,
	/** The size of the download, for the progress text. */
	DOWNLOAD_MB: 230,
	/** The label of the host's route; a machine's is `code-<name>`. */
	HOST_LABEL: "code-neo",
	/**
	 * The tmux session (in neo's own tmux server) a machine without systemd --user runs the server in. The terminal's
	 * session list leaves it out: it is not a shell of the owner's.
	 */
	TMUX_SESSION: "neo-code-server",
} as const;

/** The file name of a host-side socket without its `.sock`: a route owner id (`host` or a machine's uuid). */
export const VSCODE_OWNER_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** `<owner id>.sock`. */
export const VSCODE_SOCKET_NAME = /^[a-z0-9][a-z0-9-]{0,47}\.sock$/;

/** The host-side socket of a machine's server inside `dir`. Throws for an owner id that is not a plain name. */
export function vscodeSocketPath(dir: string, ownerId: string): string {
	if (!VSCODE_OWNER_ID.test(ownerId)) throw new Error("not a plain owner id");
	return `${dir}/${ownerId}.sock`;
}

/** The gateway label of an instance: `code-neo` for the host, `code-<machine name>` for a machine. */
export function vscodeLabel(target: string): string {
	if (target === "host") return VSCODE.HOST_LABEL;
	const slug = target
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 50)
		.replace(/-+$/g, "");
	// A machine called "neo" must not take the host's name.
	return `code-${slug === "" ? "machine" : slug === "neo" ? "neo-vm" : slug}`;
}

export const VsCodeState = z.enum([
	"stopped",
	"installing",
	"starting",
	"running",
	"stopping",
	"failed",
]);
export type VsCodeState = z.infer<typeof VsCodeState>;

/** The VS Code server of one machine and login user, as the UI shows it. */
export const VsCodeInstance = z.strictObject({
	state: VsCodeState,
	/** The step of an install or start ("Downloading VS Code server"), or the reason of a failure; no content of any file. */
	message: z.string().max(400).nullable(),
	/** The gateway route that serves it (once it runs); the Desktop view lists it as an app. */
	routeId: z
		.string()
		.regex(/^[a-z0-9]{12}$/)
		.nullable(),
	label: z.string().nullable(),
	since: EpochMs.nullable(),
});
export type VsCodeInstance = z.infer<typeof VsCodeInstance>;

export const VsCodeSessionStatus = z.strictObject({
	/** The machine of the session: `host` or a machine name. */
	target: z.string(),
	machineLabel: z.string(),
	/** The login user the server runs as (the session's own). */
	user: z.string(),
	/** Where the owner's computer reaches this machine over ssh; `host` is null for this host (the browser knows the name it uses). */
	ssh: z.strictObject({ host: z.string().nullable(), port: z.number().int() }),
	/** The session's current directory, or null when it could not be read. */
	folder: z.string().nullable(),
	/** Whether the in-neo editor can be started now; `reason` says why not. */
	inNeo: z.strictObject({ ok: z.boolean(), reason: z.string().nullable() }),
	instance: VsCodeInstance,
});
export type VsCodeSessionStatus = z.infer<typeof VsCodeSessionStatus>;

export const VsCodeStatusInput = z.strictObject({ sessionId: SessionId });
export type VsCodeStatusInput = z.infer<typeof VsCodeStatusInput>;

export const VsCodeFolder = z.strictObject({ folder: z.string().nullable() });
export type VsCodeFolder = z.infer<typeof VsCodeFolder>;

/** Where to open a running server: the route (a service window or a tab, with its ticket) and the path with the folder. */
export const VsCodeOpenResult = z.strictObject({
	routeId: z.string().regex(/^[a-z0-9]{12}$/),
	/** `/` or `/?folder=<percent-encoded>`: a safe next-path of the app. */
	path: z.string(),
});
export type VsCodeOpenResult = z.infer<typeof VsCodeOpenResult>;

/** Start and stop: the session's controller only, like typing into it. */
export const VsCodeControlInput = z.strictObject({
	sessionId: SessionId,
	device: DeviceInfo.shape.id,
});
export type VsCodeControlInput = z.infer<typeof VsCodeControlInput>;

/**
 * A Desktop window that shows the VS Code app. The page picks `windowId` once per window and renews the lease every
 * `VSCODE.WINDOW_HEARTBEAT_SEC` while the window exists; a lease that is not renewed lapses after the server's TTL.
 */
export const VsCodeWindowInput = z.strictObject({
	routeId: z.string().regex(/^[a-z0-9]{12}$/),
	windowId: z.uuid(),
});
export type VsCodeWindowInput = z.infer<typeof VsCodeWindowInput>;

export const VsCodeWindowLease = z.strictObject({
	/** A server is running behind the route and holds this lease; false: the page can stop renewing. */
	running: z.boolean(),
});
export type VsCodeWindowLease = z.infer<typeof VsCodeWindowLease>;

/** The window is closing. `stop`: stop the server too, unless another window (of any device) still uses it. */
export const VsCodeWindowCloseInput = VsCodeWindowInput.extend({
	stop: z.boolean(),
});
export type VsCodeWindowCloseInput = z.infer<typeof VsCodeWindowCloseInput>;

export const VsCodeWindowCloseResult = z.strictObject({
	/** The server was stopped (or was not running any more). */
	stopped: z.boolean(),
	/** Other windows that still hold a lease; they kept the server running. */
	others: z.number().int().min(0),
});
export type VsCodeWindowCloseResult = z.infer<typeof VsCodeWindowCloseResult>;

export const VsCodeSettings = z.strictObject({
	idleMinutes: z
		.number()
		.int()
		.min(VSCODE.IDLE_MIN_MINUTES)
		.max(VSCODE.IDLE_MAX_MINUTES),
});
export type VsCodeSettings = z.infer<typeof VsCodeSettings>;

export const DEFAULT_VSCODE_SETTINGS: VsCodeSettings = {
	idleMinutes: VSCODE.IDLE_DEFAULT_MINUTES,
};

/** A directory as the server hands it out: absolute, no control characters. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a path with a control character is refused
const CONTROL = /[\u0000-\u001f\u007f]/;
export const isUsableFolder = (folder: string): boolean =>
	folder.startsWith("/") && folder.length <= 4096 && !CONTROL.test(folder);

/**
 * The path (and query) code-server is opened at for a folder: `/?folder=<percent-encoded>`. A folder that cannot be
 * carried in a safe path (too long, not absolute, control characters) opens the server at its start page.
 */
export function vscodeOpenPath(folder: string | null | undefined): string {
	if (!folder || !isUsableFolder(folder)) return "/";
	const path = `/?folder=${encodeURIComponent(folder)}`;
	return isSafeNextPath(path) ? path : "/";
}

// Characters that may stand unescaped in one path segment of the deep link (RFC 3986 unreserved, plus ":" for IPv6).
const SEGMENT_SAFE = /^[A-Za-z0-9._~:-]$/;

function encodeSegment(value: string): string {
	let out = "";
	for (const char of value)
		out += SEGMENT_SAFE.test(char) ? char : encodeURIComponent(char);
	// encodeURIComponent leaves ! ' ( ) * alone: they are escaped too, so no quote can end up in a URL a shell may see.
	return out.replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

export class DeepLinkError extends Error {}

/**
 * `vscode://vscode-remote/ssh-remote+<user>@<host>/<folder>`: opens the owner's VS Code (with Remote-SSH installed) on a
 * folder of a machine. The user and the host are one path segment each (escaped: an IPv6 address keeps its colons, a zone
 * id becomes `%25eth0`), the folder keeps its slashes and every segment of it is escaped. Throws `DeepLinkError` for input
 * that cannot be a host or user.
 */
export function vscodeRemoteUrl(input: {
	user: string;
	host: string;
	/** The machine's ssh port; written into the link when it is not 22. */
	port?: number;
	folder?: string | null;
}): string {
	const user = input.user.trim();
	const host = input.host.trim().replace(/^\[(.*)\]$/, "$1");
	if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user))
		throw new DeepLinkError("That is not a user name");
	if (
		host === "" ||
		host.length > 253 ||
		// A leading dash would be read by ssh as an option (`-oProxyCommand=...`).
		host.startsWith("-") ||
		/[\s/\\@]/.test(host) ||
		CONTROL.test(host)
	)
		throw new DeepLinkError("That is not a host name or address");
	const port = input.port ?? 22;
	if (!Number.isInteger(port) || port < 1 || port > 65_535)
		throw new DeepLinkError("That is not an ssh port");
	// `host:port`, and `[ipv6]:port` where the colons of the address would be taken for the port's.
	const where =
		port === 22
			? encodeSegment(host)
			: host.includes(":")
				? `${encodeSegment("[")}${encodeSegment(host)}${encodeSegment("]")}:${port}`
				: `${encodeSegment(host)}:${port}`;
	const folder =
		input.folder && isUsableFolder(input.folder) ? input.folder : "/";
	const path = folder.split("/").slice(1).map(encodeSegment).join("/");
	return `vscode://vscode-remote/ssh-remote+${encodeSegment(user)}@${where}/${path}`;
}
