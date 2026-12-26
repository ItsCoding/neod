import { request as httpRequest } from "node:http";
import type { ServerHold, TerminalDriver, Tunnel } from "@neo/host";
import { HOST_TMUX_CONF, SOCKET_PATH, VM_TMUX_CONF } from "@neo/host";
import {
	type GatewayRoute,
	isUsableFolder,
	NeoError,
	type RouteUpstream,
	VSCODE,
	type VsCodeInstance,
	type VsCodeState,
	vscodeLabel,
	vscodeSocketPath,
} from "@neo/shared";
import {
	CODE_SERVER_VERSION,
	pinFor,
	SERVER_PLATFORMS_MESSAGE,
} from "./pins.js";
import {
	DETECT_SCRIPT,
	INSTALL_SCRIPT,
	installArgs,
	missingToolMessage,
	NO_KEEPER_MESSAGE,
	PROBE_SCRIPT,
	parseAnswer,
	parseDetected,
	START_SCRIPT,
	STOP_SCRIPT,
	serverRefusal,
	startArgs,
} from "./scripts.js";
import { NO_WINDOW_STOP_MS, WINDOW_LEASE_TTL_MS } from "./settings.js";

/** Who did it (absent: neo itself, for an idle stop or a server that ended). */
export interface VsCodeWho {
	actor?: string;
	ip?: string;
}

export interface VsCodeAudit extends VsCodeWho {
	/** `vscode.start`, `vscode.stop`, `vscode.open`, `vscode.idle-stop`, `vscode.ended`, `vscode.lost`, `vscode.access-update`, `vscode.access-update-failed`. */
	action: string;
	/** `<machine> as <user>`: never any content. */
	target: string;
}

/** A machine a VS Code server can run on: the host, or a machine with terminal access, with its login user. */
export interface VsCodeMachine {
	/** The route owner id: `host`, or the machine's uuid. */
	ownerId: string;
	/** The terminal target: `host`, or the machine's name. */
	target: string;
	/** For people: "This host" or the machine's name. */
	label: string;
	/** The login user the server runs as (the session's own). */
	user: string;
	vm: boolean;
	/** Why nothing can run there right now ("dev is not running"), or null. */
	unusable: string | null;
	/** Where the owner's computer reaches the machine over ssh; `host` null for this host (the browser knows its name). */
	ssh: { host: string | null; port: number };
	/**
	 * A saved ssh server, a computer neod does not manage: the driver is told so, nothing of its text is shown, and it may
	 * be away for long (the server and its route stay). `off`: "VS Code" is not switched on for it; `away`: it gives no
	 * answer at the moment.
	 */
	server?: {
		signIn: "neod-key" | "own-key" | "password";
		off: boolean;
		away: boolean;
		/** `unusable` only because it is silent: what the owner presses tries it all the same. */
		pressable?: boolean;
	};
}

/** Why the owner's press cannot try this machine at all, or null. */
export const refusalOf = (machine: VsCodeMachine): string | null =>
	machine.server?.pressable ? null : machine.unusable;

export interface VsCodeDeps {
	driver: () => Pick<
		TerminalDriver,
		"runScript" | "openTunnel" | "paneCwd" | "holdServer"
	>;
	/** A saved server that was silent has let neod in: the session list may ask it again now. */
	answered?: (target: string) => void;
	/** The gateway, once it is set up; undefined while the feature has none. */
	gateway: () =>
		| {
				putRoute(input: {
					owner: { kind: "vscode"; id: string };
					label: string;
					upstream: RouteUpstream;
					access: { kind: "any" };
					auth: "neo";
				}): Promise<GatewayRoute>;
				removeRoute(owner: { kind: "vscode"; id: string }): Promise<void>;
				routes(): GatewayRoute[];
		  }
		| undefined;
	/** The machine of a terminal target; throws a `NeoError` when it has none or is not usable. */
	locate(target: string): VsCodeMachine;
	/** The machine behind a route owner id; undefined when it is gone. */
	locateOwner(ownerId: string): VsCodeMachine | undefined;
	clock: () => number;
	idleMinutes: () => number;
	/** `action` is `vscode.<what>`; `target` names the machine and the user, never any content. */
	audit: (entry: VsCodeAudit) => void;
	onError?: (error: unknown) => void;
	/**
	 * The directory of the host-side sockets (the gateway's reserved directory: owned by neo, group of the gateway's account,
	 * mode 2750). One `<owner id>.sock` per machine, made by neo's ssh forward. Default `VSCODE.SOCKET_DIR`.
	 */
	socketDir?: string;
	/**
	 * Gives neo's key on a VM the options that allow the forward (`restrict,pty,port-forwarding`) over the connection neo
	 * already has. Called before the first tunnel of every start (a current line answers `unchanged`); rejects when the
	 * machine could not be asked. Without it a machine whose key was enrolled by an older release cannot be forwarded to.
	 * The host's line is the installer's.
	 */
	updateAccess?: (
		machine: VsCodeMachine,
		signal: AbortSignal,
	) => Promise<"updated" | "unchanged" | "no-line">;
	/** Does the server answer on this host-side socket? Default: GET /healthz over the socket. */
	health?: (socket: string) => Promise<boolean>;
	/** Runs `fn` after `ms`; returns the cancel function. Default: setTimeout. */
	schedule?: (fn: () => void, ms: number) => () => void;
	/** How often running servers are looked at (idle shutdown, a server that ended). Default 60 s; 0: never (tests call `tick`). */
	tickMs?: number;
	/** How long the tunnel and the route wait for the server to answer. Default 20 s. */
	healthWaitMs?: number;
	sleep?: (ms: number) => Promise<void>;
}

const INSTALL_TIMEOUT_MS = 20 * 60_000;
const START_TIMEOUT_MS = 90_000;
const RECONNECT_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
/** A running server whose machine does not answer this many rounds in a row is given up. */
const UNREACHABLE_ROUNDS = 5;

const STEP_TEXT: Record<string, string> = {
	download: `Downloading VS Code server (about ${VSCODE.DOWNLOAD_MB} MB)`,
	verify: "Checking the download",
	unpack: "Unpacking VS Code server",
	start: "Starting VS Code server",
};

interface Inst {
	machine: VsCodeMachine;
	state: VsCodeState;
	message: string | null;
	since: number;
	routeId: string | null;
	/** The server's socket on its machine. */
	remoteSocket: string | null;
	/** The socket neo's forward makes on this host, and the route dials. */
	localSocket: string | null;
	tunnel: Tunnel | null;
	/** The first line ssh printed when the forward ended last, or null. */
	tunnelNote: string | null;
	cancelReconnect: (() => void) | null;
	reconnects: number;
	/** A saved server's shared connection, held from the start until VS Code is stopped there. */
	hold: ServerHold | null;
	/**
	 * The try for a new forward that is under way. A press and the end of a pause share it, so that there is one forward and
	 * at most one armed pause: a second forward for the same socket would end the first.
	 */
	retry: Promise<void> | null;
	abort: AbortController;
	job: Promise<void> | null;
	lastActiveAt: number;
	unreachable: number;
	/** The Desktop windows that show this server, by the id the page picked, with when their lease lapses. */
	leases: Map<string, number>;
	/** A window held a lease since this server is known to neo (else neo does not know whether windows are in use). */
	leased: boolean;
	/** When the last window went away (closed, or its lease lapsed); null while one holds a lease. */
	windowGoneAt: number | null;
}

/** More leases than this at once are refused (a lease is a uuid the page picks). */
const MAX_LEASES = 64;

const owner = (id: string) => ({ kind: "vscode" as const, id });

/**
 * The server was started but nothing answered through the forward. ssh does not say which of the two causes it is (at the
 * log level neo runs it, and a refused channel reads the same as a missing socket), so both are named, with where to look.
 * No TCP fallback.
 */
function unreachableText(
	machine: VsCodeMachine,
	note: string | null,
	sshEnded: boolean,
): string {
	const why = note ? ` (${note})` : "";
	if (machine.server)
		return serverUnreachableText(
			machine.label,
			machine.server.signIn,
			sshEnded,
		);
	// ssh itself ended (it could not connect, the key was refused, ...): that is the cause, not a refused forward.
	if (sshEnded)
		return `VS Code server was started but neod could not reach it${why}: the ssh connection to ${machine.vm ? machine.label : "this host"} ended before the server answered`;
	const where = machine.vm
		? `${machine.label}'s sshd (DisableForwarding, AllowStreamLocalForwarding, its journal line "refused streamlocal port forward"; the key line of neod must say port-forwarding, set up Terminal access again if it does not)`
		: `this host's sshd (DisableForwarding, AllowStreamLocalForwarding, its journal line "refused streamlocal port forward"; the key line of neod must say port-forwarding, run the neod installer again if it does not)`;
	return `VS Code server was started but neod could not reach it${why}: sshd refused the forward, or the server's socket is gone. Check ${where}`;
}

/** The same for a saved server: nothing ssh or the server said is in it. */
function serverUnreachableText(
	name: string,
	signIn: "neod-key" | "own-key" | "password",
	sshEnded: boolean,
): string {
	const head = "VS Code server was started but neod could not reach it";
	if (sshEnded)
		return `${head}: the ssh connection to ${name} ended before the server answered`;
	const sshd = `its sshd must not forbid it (DisableForwarding, AllowStreamLocalForwarding)`;
	const hint = {
		"neod-key": `neod's line in authorized_keys there must say port-forwarding (switch VS Code off and on again for ${name}), and ${sshd}`,
		"own-key": `neod does not change a key of yours: its line in authorized_keys there must allow port forwarding (not "restrict" without "port-forwarding"), and ${sshd}`,
		password: `neod signs in there with your password, so ${sshd}`,
	}[signIn];
	return `${head}: ${name} refused the connection to it, or the server's socket is gone. Check that ${hint}`;
}

// Control and format characters (bidi overrides, zero-width) of a machine's ssh output are replaced before it is shown.
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/gu;

/** GET /healthz over a unix socket: 200 means the server behind it is up. */
const defaultHealth = (socket: string): Promise<boolean> =>
	new Promise((resolve) => {
		const req = httpRequest(
			{
				socketPath: socket,
				path: "/healthz",
				method: "GET",
				headers: { host: "localhost" },
				timeout: 2000,
			},
			(res) => {
				res.resume();
				resolve(res.statusCode === 200);
			},
		);
		req.once("timeout", () => req.destroy());
		req.once("error", () => resolve(false));
		req.end();
	});

/**
 * The VS Code server (code-server) of the terminal's machines: installed on demand into the login user's home, started
 * on a unix socket that only that user can open, reached through neo's own `ssh -L` forward to a socket of the host that
 * only neo and the gateway's account can open, and published as the desktop-only gateway route that dials that socket.
 * Stopped on request, when it ends, or when nobody has used it for the idle time. One instance per machine; the state
 * lives on the machine (a restarted neo finds it again with a probe). No TCP port is ever opened for it.
 */
export class VsCodeService {
	readonly #d: VsCodeDeps;
	readonly #insts = new Map<string, Inst>();
	readonly #discovered = new Set<string>();
	readonly #discovering = new Map<string, Promise<void>>();
	readonly #socketDir: string;
	#timer: ReturnType<typeof setInterval> | undefined;
	#ticking = false;

	constructor(deps: VsCodeDeps) {
		this.#d = deps;
		this.#socketDir = deps.socketDir ?? VSCODE.SOCKET_DIR;
	}

	// ---- lifecycle ----------------------------------------------------------------------------------------------

	/** Starts the periodic look at running servers. */
	begin(): void {
		const every = this.#d.tickMs ?? 60_000;
		if (every <= 0 || this.#timer) return;
		this.#timer = setInterval(() => void this.tick(), every);
		this.#timer.unref();
	}

	/**
	 * Ends neo's side only: the tunnels and timers. The servers on the machines keep running (they stop themselves after
	 * the idle time, and a restarted neo finds them again), so a restart of neo does not close anyone's editor.
	 */
	end(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = undefined;
		for (const inst of this.#insts.values()) {
			inst.abort.abort();
			this.#disconnect(inst);
			inst.hold?.release();
			inst.hold = null;
		}
	}

	/** After a restart: finds the servers behind the routes this service published, and drops routes whose server is gone. */
	async recover(): Promise<void> {
		const gateway = this.#d.gateway();
		if (!gateway) return;
		for (const route of gateway.routes()) {
			if (route.owner.kind !== "vscode") continue;
			const machine = this.#d.locateOwner(route.owner.id);
			if (!machine) {
				await gateway.removeRoute(route.owner).catch(() => undefined);
				continue;
			}
			// a saved server that is off, blocked or silent is asked nothing
			if (!(machine.server && machine.unusable))
				await this.#discover(machine).catch((error) =>
					this.#d.onError?.(error),
				);
			if (!this.#insts.has(machine.ownerId))
				await gateway.removeRoute(route.owner).catch(() => undefined);
		}
	}

	// ---- what the UI asks ------------------------------------------------------------------------------------------

	/** The machine of a terminal target, usable or not (the UI shows why it is not). */
	describe(target: string): VsCodeMachine {
		return this.#d.locate(target);
	}

	/** The machine behind a route owner id, or undefined when it is gone. */
	machineOfOwner(ownerId: string): VsCodeMachine | undefined {
		return this.#d.locateOwner(ownerId);
	}

	/** The title of the route's window ("VS Code (This host)"); undefined once the machine is gone. */
	nameOf(ownerId: string): string | undefined {
		const machine = this.#d.locateOwner(ownerId);
		return machine ? `VS Code (${machine.label})` : undefined;
	}

	/** The instance of a machine. The first look after a restart asks the machine whether a server still runs. */
	async status(target: string): Promise<VsCodeInstance> {
		const machine = this.#d.locate(target);
		if (!this.#insts.has(machine.ownerId) && !machine.unusable) {
			await this.#discover(machine).catch(() => undefined);
		}
		return this.#view(machine, this.#insts.get(machine.ownerId));
	}

	/** The session's current directory on its machine, or null when tmux cannot say. */
	async folder(sessionId: string, target: string): Promise<string | null> {
		try {
			const path = await this.#d
				.driver()
				.paneCwd?.(sessionId, target === "host" ? undefined : target);
			return path && isUsableFolder(path) ? path : null;
		} catch {
			return null;
		}
	}

	/**
	 * Gets the server going (or finds it running) and returns at once; the work goes on in the background and shows in
	 * `status`. A server that is already starting or running is left alone.
	 */
	async start(target: string, who: VsCodeWho = {}): Promise<VsCodeInstance> {
		const machine = this.#d.locate(target);
		const refusal = refusalOf(machine);
		if (refusal) throw new NeoError("CONFLICT", refusal);
		if (!this.#d.gateway())
			throw new NeoError(
				"UNAVAILABLE",
				"Set up the gateway first (Settings > Names & DNS): VS Code in neod is served through it",
			);
		const current = this.#insts.get(machine.ownerId);
		if (
			current &&
			(current.state === "installing" ||
				current.state === "starting" ||
				current.state === "stopping" ||
				current.state === "running")
		) {
			// cut off and waiting out a pause: the owner's press does not wait for its end
			if (machine.server && current.state === "running" && !current.tunnel) {
				await this.#retry(current);
				current.reconnects = 0;
			}
			return this.#view(machine, current);
		}
		if (current) this.#forget(current);
		const inst = this.#create(machine, "installing");
		inst.message = `Installing VS Code server, about ${VSCODE.DOWNLOAD_MB} MB`;
		this.#d.audit({
			...who,
			action: "vscode.start",
			target: `${machine.label} as ${machine.user}`,
		});
		this.#discovered.add(machine.ownerId);
		inst.job = this.#startJob(inst).finally(() => {
			inst.job = null;
		});
		return this.#view(machine, inst);
	}

	/** The route of a running server, for opening it; refuses while it is not running. */
	running(target: string): { routeId: string; label: string } {
		const machine = this.#d.locate(target);
		const inst = this.#insts.get(machine.ownerId);
		if (inst?.state !== "running" || !inst.routeId)
			throw new NeoError("CONFLICT", "VS Code is not running on this machine");
		return { routeId: inst.routeId, label: vscodeLabel(machine.target) };
	}

	/** Stops the server, closes its tunnel and takes its route away. Works on a failed or half-started one too. */
	async stop(
		target: string,
		who: VsCodeWho = {},
		action = "vscode.stop",
	): Promise<VsCodeInstance> {
		const machine = this.#d.locate(target);
		const inst = this.#insts.get(machine.ownerId);
		this.#d.audit({
			...who,
			action,
			target: `${machine.label} as ${machine.user}`,
		});
		if (inst) {
			inst.state = "stopping";
			inst.message = "Stopping VS Code server";
			inst.abort.abort();
			await inst.job?.catch(() => undefined);
		}
		const note = await this.#teardown(machine, inst, true);
		return {
			state: "stopped",
			message: note,
			routeId: null,
			label: null,
			since: this.#d.clock(),
		};
	}

	/** Whether neod knows of a server of this owner (starting, running or failed). */
	has(ownerId: string): boolean {
		return this.#insts.has(ownerId);
	}

	/**
	 * Ends what is open through the forward to an owner's server (the windows of a browser) by closing the forward and opening
	 * it again; the server on the machine runs on. A window that may stay connects again by itself.
	 */
	cut(ownerId: string): void {
		const inst = this.#insts.get(ownerId);
		if (inst?.state !== "running" || !inst.tunnel) return;
		this.#disconnect(inst);
		// a forward that does not come up is tried again after the usual pause
		this.#retry(inst).catch(() => {});
	}

	/** `cut` for every server this process has a forward to whose owner `concerns` says yes to. */
	cutWhere(concerns: (ownerId: string) => boolean): void {
		for (const ownerId of this.#insts.keys())
			if (concerns(ownerId)) this.cut(ownerId);
	}

	/**
	 * Lets an owner's server go without asking its machine (a saved server that was switched off while it is away, or whose
	 * settings changed): the start is ended, the tunnel closed and the route removed.
	 */
	async drop(ownerId: string): Promise<void> {
		const inst = this.#insts.get(ownerId);
		if (inst) {
			inst.state = "stopping";
			inst.abort.abort();
			await inst.job?.catch(() => undefined);
			this.#forget(inst);
		}
		this.#discovered.delete(ownerId);
		await this.#d
			.gateway()
			?.removeRoute(owner(ownerId))
			.catch((error) => this.#d.onError?.(error));
	}

	// ---- the Desktop windows -------------------------------------------------------------------------------------

	/**
	 * A Desktop window shows this server (the page calls this when the editor has loaded and then every
	 * `VSCODE.WINDOW_HEARTBEAT_SEC`). false: no running server is behind the owner, so the page can stop beating.
	 */
	lease(ownerId: string, windowId: string): boolean {
		const inst = this.#insts.get(ownerId);
		if (inst?.state !== "running") return false;
		const now = this.#d.clock();
		this.#pruneLeases(inst, now);
		if (!inst.leases.has(windowId) && inst.leases.size >= MAX_LEASES)
			return false;
		inst.leases.set(windowId, now + WINDOW_LEASE_TTL_MS);
		inst.leased = true;
		inst.windowGoneAt = null;
		return true;
	}

	/**
	 * A Desktop window is closing. Its lease ends at once. With `stop` the server is stopped as well, unless another window
	 * (of any device) still holds a lease on it; then it stays and `others` says how many. Without `stop` the server runs
	 * on, and goes `NO_WINDOW_STOP_MS` after the last window if nobody uses it. Safe to repeat, and for a server that is
	 * already gone or whose machine is.
	 */
	async windowClosed(
		ownerId: string,
		windowId: string,
		options: { stop: boolean },
		who: VsCodeWho = {},
	): Promise<{ stopped: boolean; others: number }> {
		const inst = this.#insts.get(ownerId);
		if (!inst) return { stopped: true, others: 0 };
		const now = this.#d.clock();
		inst.leases.delete(windowId);
		this.#pruneLeases(inst, now);
		const others = inst.leases.size;
		if (others === 0 && inst.leased) inst.windowGoneAt = now;
		if (!options.stop || others > 0) return { stopped: false, others };
		const machine = this.#d.locateOwner(ownerId);
		if (!machine) {
			await this.#teardown(inst.machine, inst, false);
			return { stopped: true, others: 0 };
		}
		await this.stop(machine.target, who);
		return { stopped: true, others: 0 };
	}

	/** Forgets the leases that lapsed; when that leaves none, remembers when the last one did. */
	#pruneLeases(inst: Inst, now: number): void {
		let lapsedAt = 0;
		for (const [id, until] of inst.leases) {
			if (until > now) continue;
			inst.leases.delete(id);
			lapsedAt = Math.max(lapsedAt, until);
		}
		if (lapsedAt > 0 && inst.leases.size === 0 && inst.leased)
			inst.windowGoneAt = Math.max(inst.windowGoneAt ?? 0, lapsedAt);
	}

	// ---- the periodic look ---------------------------------------------------------------------------------------

	/** Looks at every running server: ended ones are cleaned up, idle ones are stopped. */
	async tick(): Promise<void> {
		if (this.#ticking) return;
		this.#ticking = true;
		try {
			for (const inst of [...this.#insts.values()]) {
				if (inst.state !== "running" || inst.job) continue;
				await this.#look(inst).catch((error) => this.#d.onError?.(error));
			}
		} finally {
			this.#ticking = false;
		}
	}

	/**
	 * A saved server that gives no answer may only be asleep: the server and its route stay, so that the editor's page
	 * reconnects by itself. Given up once no window holds it and the idle time has passed (it stops itself there as well).
	 */
	async #away(inst: Inst): Promise<void> {
		const { machine } = inst;
		const now = this.#d.clock();
		this.#pruneLeases(inst, now);
		if (inst.leases.size > 0) return;
		if (now - inst.lastActiveAt < this.#d.idleMinutes() * 60_000) return;
		this.#d.audit({
			action: "vscode.lost",
			target: `${machine.label} as ${machine.user}`,
		});
		await this.#teardown(machine, inst, false);
	}

	async #look(inst: Inst): Promise<void> {
		const { machine } = inst;
		// asked nothing while the session list has it as silent: each question would be a try to reach it
		if (machine.server && this.#d.locateOwner(machine.ownerId)?.server?.away)
			return this.#away(inst);
		let answer: ReturnType<typeof parseAnswer>;
		try {
			answer = await this.#run(machine, PROBE_SCRIPT, [], {
				signal: inst.abort.signal,
			});
		} catch {
			if (machine.server) return this.#away(inst);
			inst.unreachable += 1;
			if (inst.unreachable >= UNREACHABLE_ROUNDS) {
				this.#d.audit({
					action: "vscode.lost",
					target: `${machine.label} as ${machine.user}`,
				});
				await this.#teardown(machine, inst, false);
			}
			return;
		}
		inst.unreachable = 0;
		// a saved server's tunnel is not proven by being opened: its pauses start again once the server answers
		if (machine.server) inst.reconnects = 0;
		if (answer.kind !== "running") {
			this.#d.audit({
				action: "vscode.ended",
				target: `${machine.label} as ${machine.user}`,
			});
			await this.#teardown(machine, inst, false);
			return;
		}
		const now = this.#d.clock();
		// No heartbeat to read (the file is not there yet, or elsewhere): neo cannot tell use from idleness and stops
		// nothing; the server's own idle timer (--idle-timeout-seconds) is the safety net.
		if (answer.heartbeatAgeSec === null) return;
		// A heartbeat file from an earlier run is older than this run: the time since the start caps the idleness.
		const idleFor = Math.min(
			answer.heartbeatAgeSec,
			answer.sinceStartSec ?? Number.POSITIVE_INFINITY,
		);
		inst.lastActiveAt = Math.max(inst.lastActiveAt, now - idleFor * 1000);
		// A server that had a Desktop window and has none: stopped a while after the last one went away, unless the editor
		// is still in use (a tab of "Open in new tab"). A server never seen with a window follows the idle time only.
		if (inst.leased) {
			this.#pruneLeases(inst, now);
			if (
				inst.leases.size === 0 &&
				inst.windowGoneAt !== null &&
				now - Math.max(inst.windowGoneAt, inst.lastActiveAt) >=
					NO_WINDOW_STOP_MS
			) {
				await this.stop(machine.target, {}, "vscode.window-stop");
				return;
			}
		}
		if (now - inst.lastActiveAt >= this.#d.idleMinutes() * 60_000)
			await this.stop(machine.target, {}, "vscode.idle-stop");
	}

	// ---- the work ---------------------------------------------------------------------------------------------------

	#create(machine: VsCodeMachine, state: VsCodeState): Inst {
		const inst: Inst = {
			machine,
			state,
			message: null,
			since: this.#d.clock(),
			routeId: null,
			remoteSocket: null,
			localSocket: null,
			tunnel: null,
			tunnelNote: null,
			cancelReconnect: null,
			reconnects: 0,
			hold: null,
			retry: null,
			abort: new AbortController(),
			job: null,
			lastActiveAt: this.#d.clock(),
			unreachable: 0,
			leases: new Map(),
			leased: false,
			windowGoneAt: null,
		};
		this.#insts.set(machine.ownerId, inst);
		return inst;
	}

	/** Ends neod's side of the forward: the armed pause and the forward itself, whose end then asks for nothing. */
	#disconnect(inst: Inst): void {
		inst.cancelReconnect?.();
		inst.cancelReconnect = null;
		const tunnel = inst.tunnel;
		inst.tunnel = null;
		tunnel?.close();
	}

	/** Drops a record and what it holds (the tunnel); the route and the process are `#teardown`'s. */
	#forget(inst: Inst): void {
		// whatever is still under way for it (a try for a forward, a start) opens and arms nothing any more
		inst.abort.abort();
		this.#disconnect(inst);
		inst.hold?.release();
		inst.hold = null;
		if (this.#insts.get(inst.machine.ownerId) === inst)
			this.#insts.delete(inst.machine.ownerId);
	}

	#view(machine: VsCodeMachine, inst: Inst | undefined): VsCodeInstance {
		if (!inst)
			return {
				state: "stopped",
				message: null,
				routeId: null,
				label: null,
				since: null,
			};
		return {
			state: inst.state,
			message: inst.message,
			routeId: inst.routeId,
			label: inst.routeId ? vscodeLabel(machine.target) : null,
			since: inst.since,
		};
	}

	/** A hold of a saved server's shared connection; null for a machine, or a driver without one. */
	#holdOf(machine: VsCodeMachine): ServerHold | null {
		if (!machine.server) return null;
		return this.#d.driver().holdServer?.(machine.target) ?? null;
	}

	/**
	 * Signs in to a saved server unless its connection is there, and keeps it: everything of its VS Code is then a channel
	 * of that one connection. A sign-in is never cut; a stop only stops waiting for it.
	 */
	async #connect(inst: Inst): Promise<void> {
		const { signal } = inst.abort;
		const stopped = () =>
			new NeoError("CONFLICT", "VS Code server was stopped");
		// before a hold is taken: nobody would let go of one for a record that was dropped
		if (signal.aborted) throw stopped();
		inst.hold ??= this.#holdOf(inst.machine);
		if (!inst.hold) return;
		let leave = () => {};
		try {
			await Promise.race([
				inst.hold.connect(),
				new Promise<never>((_resolve, reject) => {
					leave = () => reject(stopped());
					signal.addEventListener("abort", leave, { once: true });
				}),
			]);
		} finally {
			signal.removeEventListener("abort", leave);
		}
		if (this.#d.locateOwner(inst.machine.ownerId)?.server?.away)
			this.#d.answered?.(inst.machine.target);
	}

	/**
	 * One try for a new forward to a running server: signs in to a saved one and opens it. The owner's press asks for it
	 * now, instead of at the end of the pause. When it leaves no forward, the next pause starts.
	 */
	#retry(inst: Inst): Promise<void> {
		inst.cancelReconnect?.();
		inst.cancelReconnect = null;
		inst.retry ??= (async () => {
			await this.#connect(inst);
			await this.#openTunnel(inst);
		})().finally(() => {
			inst.retry = null;
			this.#reconnect(inst);
		});
		return inst.retry;
	}

	async #run(
		machine: VsCodeMachine,
		script: string,
		args: string[],
		options: {
			timeoutMs?: number;
			signal?: AbortSignal;
			onLine?: (line: string) => void;
		} = {},
	) {
		const driver = this.#d.driver();
		if (!driver.runScript)
			throw new NeoError(
				"UNAVAILABLE",
				"This machine cannot run VS Code server (the terminal driver cannot run programs there)",
			);
		const result = await driver.runScript({
			target: machine.target === "host" ? undefined : machine.target,
			script,
			args,
			...options,
			...(machine.server ? { savedServer: true as const } : {}),
		});
		if (!machine.server) return parseAnswer(result.stdout, result.stderr);
		try {
			return parseAnswer(result.stdout);
		} catch (error) {
			throw serverRefusal(machine.label, error);
		}
	}

	async #detect(machine: VsCodeMachine, signal: AbortSignal) {
		const driver = this.#d.driver();
		const result = await driver.runScript?.({
			target: machine.target === "host" ? undefined : machine.target,
			script: DETECT_SCRIPT,
			signal,
			...(machine.server ? { savedServer: true as const } : {}),
		});
		if (!result)
			throw new NeoError(
				"UNAVAILABLE",
				"This machine cannot run VS Code server",
			);
		// A refusal line (no home directory) is an answer too.
		try {
			parseAnswer(result.stdout, machine.server ? "" : result.stderr);
		} catch (error) {
			throw machine.server ? serverRefusal(machine.label, error) : error;
		}
		return parseDetected(result.stdout);
	}

	async #startJob(inst: Inst): Promise<void> {
		const { machine } = inst;
		const cancelled = () => {
			if (inst.abort.signal.aborted)
				throw new NeoError("CONFLICT", "VS Code server was stopped");
		};
		try {
			// one sign-in for the whole start: the scripts and the forward are channels of this connection
			await this.#connect(inst);
			cancelled();
			// the owner id marks who uses the folders there (a saved server's removal looks at it)
			const known = await this.#run(
				machine,
				PROBE_SCRIPT,
				[machine.ownerId, "start"],
				{ signal: inst.abort.signal },
			);
			cancelled();
			if (known.kind === "running") {
				await this.#attach(inst, known.socket);
				return;
			}
			const found = await this.#detect(machine, inst.abort.signal);
			cancelled();
			const missing = missingToolMessage(found);
			if (missing) throw new NeoError("UNAVAILABLE", missing);
			let pin: ReturnType<typeof pinFor>;
			try {
				pin = pinFor(found.os, found.arch);
			} catch (error) {
				// its words for the system and the CPU are the server's own
				throw machine.server
					? new NeoError("UNAVAILABLE", SERVER_PLATFORMS_MESSAGE)
					: error;
			}
			await this.#run(
				machine,
				INSTALL_SCRIPT,
				installArgs(CODE_SERVER_VERSION, pin),
				{
					timeoutMs: INSTALL_TIMEOUT_MS,
					signal: inst.abort.signal,
					onLine: (line) => {
						const step = /^STEP (\w+)$/.exec(line)?.[1];
						if (step && STEP_TEXT[step]) inst.message = STEP_TEXT[step];
					},
				},
			);
			cancelled();
			inst.state = "starting";
			inst.message = STEP_TEXT.start ?? null;
			const mode = found.systemd ? "systemd" : found.tmux ? "tmux" : null;
			if (!mode) throw new NeoError("UNAVAILABLE", NO_KEEPER_MESSAGE);
			const started = await this.#run(
				machine,
				START_SCRIPT,
				startArgs({
					version: CODE_SERVER_VERSION,
					// The server's own idle timer is only the safety net for a neo that is gone: two minutes behind neo's.
					idleSeconds: (this.#d.idleMinutes() + 2) * 60,
					mode,
					tmuxConf:
						machine.vm || machine.server ? VM_TMUX_CONF : HOST_TMUX_CONF,
				}),
				{ timeoutMs: START_TIMEOUT_MS, signal: inst.abort.signal },
			);
			cancelled();
			// `OK <socket> [reused]`: the path goes into an ssh option, so it is checked here, not trusted.
			const socket =
				started.kind === "ok" ? (started.detail.split(" ")[0] ?? "") : "";
			await this.#attach(inst, socket);
		} catch (error) {
			await this.#fail(inst, error);
		}
	}

	/** The server listens on `remoteSocket` of the machine: reach it from the host, publish the route. */
	async #attach(inst: Inst, remoteSocket: string): Promise<void> {
		const { machine } = inst;
		// The machine names the socket, and the name goes into an ssh option: it must be the server's own socket, in the
		// login user's run directory, not any socket that user could open.
		if (
			!SOCKET_PATH.test(remoteSocket) ||
			remoteSocket.length > VSCODE.SOCKET_PATH_MAX ||
			!remoteSocket.endsWith(`/${VSCODE.RUN_DIR}/s`)
		)
			throw new NeoError(
				"UNAVAILABLE",
				"The machine did not name the server's socket",
			);
		inst.remoteSocket = remoteSocket;
		inst.state = "starting";
		inst.message = "Connecting to VS Code server";
		inst.localSocket = vscodeSocketPath(this.#socketDir, machine.ownerId);
		const localSocket = inst.localSocket;
		await this.#updateAccess(inst);
		// A stop during the access check ends here: no tunnel is opened for a start that was cancelled.
		if (inst.abort.signal.aborted)
			throw new NeoError("CONFLICT", "VS Code server was stopped");
		inst.message = "Connecting to VS Code server";
		await this.#openTunnel(inst);
		if (!(await this.#waitHealthy(inst, localSocket)))
			// `inst.tunnel` is null when ssh itself ended (its own words are in the note): sshd is not to blame then.
			throw new NeoError(
				"UNAVAILABLE",
				unreachableText(machine, inst.tunnelNote, inst.tunnel === null),
			);
		const gateway = this.#d.gateway();
		if (!gateway)
			throw new NeoError("UNAVAILABLE", "The gateway is not set up");
		const route = await gateway.putRoute({
			owner: owner(machine.ownerId),
			label: vscodeLabel(machine.target),
			upstream: { kind: "unix", path: localSocket, scheme: "http" },
			access: { kind: "any" },
			auth: "neo",
		});
		if (inst.abort.signal.aborted) {
			// stopped while the route was being made: it must not stay
			await gateway.removeRoute(owner(machine.ownerId)).catch(() => undefined);
			throw new NeoError("CONFLICT", "VS Code server was stopped");
		}
		inst.routeId = route.id;
		inst.state = "running";
		inst.message = null;
		inst.since = this.#d.clock();
		inst.lastActiveAt = this.#d.clock();
		// the forward may have ended while the route was being made
		this.#reconnect(inst);
	}

	/**
	 * The forward from the host's socket to the machine's (ssh to the session's login user, the host included). The host
	 * socket is made 0660 in the reserved directory: only neo and the gateway's account can open it.
	 */
	async #openTunnel(inst: Inst): Promise<void> {
		// one that stands is never replaced
		if (inst.tunnel) return;
		const { machine } = inst;
		const driver = this.#d.driver();
		if (
			!driver.openTunnel ||
			inst.localSocket === null ||
			inst.remoteSocket === null
		)
			throw new NeoError(
				"UNAVAILABLE",
				"This machine cannot be reached from the host for VS Code (no tunnel)",
			);
		// a forward to a saved server is opened only while its switch is on
		if (machine.server) {
			const now = this.#d.locateOwner(machine.ownerId)?.server;
			if (!now || now.off)
				throw new NeoError("CONFLICT", "VS Code server was stopped");
		}
		inst.tunnelNote = null;
		const tunnel = await driver.openTunnel({
			target: machine.target,
			localSocket: inst.localSocket,
			remoteSocket: inst.remoteSocket,
			...(machine.server ? { savedServer: true as const } : {}),
		});
		// stopped or let go while it was opening: nothing may hold it
		if (
			inst.abort.signal.aborted ||
			this.#insts.get(machine.ownerId) !== inst
		) {
			tunnel.close();
			return;
		}
		inst.tunnel = tunnel;
		tunnel.onExit((_code, stderr) => {
			if (inst.tunnel !== tunnel) return;
			inst.tunnel = null;
			// What ssh said when it ended ("Permission denied", "bind: Address already in use"): shown if the server never answers.
			inst.tunnelNote = machine.server
				? null
				: stderr
						.trim()
						.split("\n")[0]
						?.replace(CONTROL_CHARS, " ")
						.slice(0, 200) || null;
			this.#reconnect(inst);
		});
	}

	/**
	 * The tunnel dropped (the machine rebooted, the network blinked): opens it again, slowly backing off. Asks for nothing
	 * while a forward stands, a try is under way or a pause is armed already.
	 */
	#reconnect(inst: Inst): void {
		if (inst.state !== "running" || inst.abort.signal.aborted) return;
		if (inst.tunnel || inst.retry || inst.cancelReconnect) return;
		const wait =
			RECONNECT_MS[Math.min(inst.reconnects, RECONNECT_MS.length - 1)] ??
			30_000;
		inst.reconnects += 1;
		const schedule =
			this.#d.schedule ??
			((fn, ms) => {
				const t = setTimeout(fn, ms);
				t.unref();
				return () => clearTimeout(t);
			});
		inst.cancelReconnect = schedule(() => {
			inst.cancelReconnect = null;
			if (inst.state !== "running" || inst.abort.signal.aborted) return;
			const server = inst.machine.server;
			const now = server
				? this.#d.locateOwner(inst.machine.ownerId)
				: undefined;
			// a silent saved server, and one whose sign-in is not settled, is not tried: the pauses go on
			if (now?.server?.away || now?.unusable) {
				this.#reconnect(inst);
				return;
			}
			this.#retry(inst).then(
				() => {
					if (!server) inst.reconnects = 0;
				},
				(error) => {
					// a saved server that is away or refuses is nothing to log
					if (!(server && error instanceof NeoError)) this.#d.onError?.(error);
				},
			);
		}, wait);
	}

	/**
	 * A VM enrolled by an older release has a key line that forbids the forward (`restrict` without `port-forwarding`),
	 * and ssh gives no usable sign of it, so the line is made current before the first tunnel of every start: one ssh
	 * exec that answers `unchanged` when nothing is to do. A failure does not stop the start (the line may be fine); it
	 * is reported and audited, and a missing answer from the forward then ends in the sentence that names both causes.
	 */
	async #updateAccess(inst: Inst): Promise<void> {
		const { machine } = inst;
		if (!machine.vm || !this.#d.updateAccess) return;
		const target = `${machine.label} as ${machine.user}`;
		inst.message = "Checking neod's access to the machine";
		try {
			const outcome = await this.#d.updateAccess(machine, inst.abort.signal);
			if (outcome === "updated")
				this.#d.audit({ action: "vscode.access-update", target });
			else if (outcome === "no-line")
				this.#d.audit({ action: "vscode.access-update-failed", target });
		} catch (error) {
			if (inst.abort.signal.aborted) return;
			this.#d.onError?.(error);
			this.#d.audit({ action: "vscode.access-update-failed", target });
		}
	}

	/** Waits for the server to answer through the forward; false when it never does. */
	async #waitHealthy(inst: Inst, socket: string): Promise<boolean> {
		const signal = inst.abort.signal;
		const health = this.#d.health ?? defaultHealth;
		const sleep =
			this.#d.sleep ??
			((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
		const limit = this.#d.healthWaitMs ?? 20_000;
		for (let waited = 0; waited <= limit && !signal.aborted; waited += 500) {
			if (await health(socket)) return true;
			await sleep(500);
		}
		return false;
	}

	async #fail(inst: Inst, error: unknown): Promise<void> {
		const { machine } = inst;
		const aborted = inst.abort.signal.aborted;
		if (!(error instanceof NeoError)) this.#d.onError?.(error);
		// What was started stays no longer than the failure: no process without a route, no tunnel without a user.
		this.#disconnect(inst);
		inst.localSocket = null;
		inst.remoteSocket = null;
		if (aborted) return; // `stop` is cleaning up
		await this.#run(machine, STOP_SCRIPT, [], { timeoutMs: 20_000 }).catch(
			() => undefined,
		);
		// only now: without the hold the script above would have signed in once more after a sign-in that failed
		inst.hold?.release();
		inst.hold = null;
		inst.state = "failed";
		inst.message =
			error instanceof NeoError
				? error.message
				: "VS Code server could not be started";
		inst.since = this.#d.clock();
	}

	/** Takes everything of a server away. `stopProcess` false: it has ended already (or the machine is gone). */
	async #teardown(
		machine: VsCodeMachine,
		inst: Inst | undefined,
		stopProcess: boolean,
	): Promise<string | null> {
		let note: string | null = null;
		// taken off before `#forget`, which would let it go: the stop script still needs the connection
		let hold = inst?.hold ?? null;
		if (inst) {
			inst.hold = null;
			this.#forget(inst);
		}
		const gateway = this.#d.gateway();
		await gateway?.removeRoute(owner(machine.ownerId)).catch((error) => {
			this.#d.onError?.(error);
		});
		if (stopProcess) {
			hold ??= this.#holdOf(machine);
			try {
				// a server that can be reached is tried now, not at the end of somebody else's pause
				await hold?.connect();
				await this.#run(machine, STOP_SCRIPT, [], { timeoutMs: 30_000 });
			} catch {
				note = `Could not reach ${machine.label} to stop the server; it stops itself after ${this.#d.idleMinutes() + 2} minutes without use`;
			}
		}
		hold?.release();
		this.#discovered.add(machine.ownerId);
		return note;
	}

	/** Asks the machine whether a server runs there (after a restart of neo) and takes it over. */
	#discover(machine: VsCodeMachine): Promise<void> {
		const running = this.#discovering.get(machine.ownerId);
		if (running) return running;
		if (!this.#d.gateway()) return Promise.resolve();
		if (
			this.#discovered.has(machine.ownerId) ||
			this.#insts.has(machine.ownerId)
		)
			return Promise.resolve();
		const work = (async () => {
			let hold = this.#holdOf(machine);
			try {
				await hold?.connect();
				const answer = await this.#run(
					machine,
					PROBE_SCRIPT,
					[machine.ownerId],
					{ timeoutMs: 15_000 },
				);
				// A start that began while the machine was asked has its own record and job: this look is moot.
				if (answer.kind !== "running" || this.#insts.has(machine.ownerId))
					return;
				// switched off while it was asked
				if (
					machine.server &&
					this.#d.locateOwner(machine.ownerId)?.server?.off !== false
				)
					return;
				const inst = this.#create(machine, "starting");
				inst.message = "Connecting to VS Code server";
				// the server's record keeps the connection from here
				inst.hold = hold;
				hold = null;
				try {
					await this.#attach(inst, answer.socket);
				} catch (error) {
					await this.#fail(inst, error);
				}
			} finally {
				hold?.release();
				this.#discovered.add(machine.ownerId);
				this.#discovering.delete(machine.ownerId);
			}
		})();
		this.#discovering.set(machine.ownerId, work);
		return work;
	}
}
