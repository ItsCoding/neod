import {
	type ClipboardEntry,
	type DeviceInfo,
	ServerFrame,
	TERMINAL_CLOSE,
	TERMINAL_GONE,
	type TerminalGone,
	type TerminalRole,
	type TerminalSession,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useVisible } from "@/features/activity/useVisible";
import { onceAllowedMore } from "@/lib/allowed-more";
import { meQueryKey } from "@/lib/session";
import { useWindowVisible } from "@/lib/window";
import { clipboardStore, retainClipboard } from "./clipboard";
import { currentDevice } from "./device";
import type { SocketGateControl } from "./gate";

export type SocketState =
	| "connecting"
	| "live"
	| "reconnecting"
	/** 4401: the sign-in is gone; the auth gate sends the page to /login. */
	| "expired"
	/** 4403 (and 4429): the server refused; `reason` says why. */
	| "forbidden"
	/** 4410: the session is gone. An `exit` frame alone does not end it (tmux may just have been detached). */
	| "ended"
	/** 4404 */
	| "missing"
	/** The owner left on purpose, or 4408: this device was detached on purpose. `retry()` reattaches. */
	| "detached"
	/** 4409: another tab of this browser took the session over. `retry()` takes it back. */
	| "replaced"
	/** Too many connection attempts failed without ever reaching `hello`. `retry()` tries again. */
	| "unreachable";

/** What the socket needs from the terminal on screen. */
export type SocketIo = {
	/** PTY output. */
	onData: (bytes: Uint8Array) => void;
	/** Clear the screen: the server's redraw that follows a `hello` is authoritative. */
	onReset: () => void;
	getSize: () => { cols: number; rows: number };
	/**
	 * A program in the session copied something (a live `clipboard` frame; the history that arrives with `hello` does not
	 * call this). `controller`: this device controls the session, so it is the one that puts the text on the clipboard.
	 */
	onClipboard?: (entry: ClipboardEntry, info: { controller: boolean }) => void;
};

export type TerminalSocket = {
	state: SocketState;
	/** The role the server gave us; null until the first `hello`. */
	role: TerminalRole | null;
	session: TerminalSession | null;
	/** Round trip of the last ping. */
	latencyMs: number | null;
	/** Set by a `moved` frame: the device that took the session over. */
	moved: DeviceInfo | null;
	/** The server's words for a refusal. */
	reason: string | null;
	/** `ended` or `missing` only, where neod knows: the owner ended the session, or took it off the list. */
	gone: TerminalGone | null;
	/** Exit code of the shell, once it ended (null: killed by a signal). */
	exitCode: number | null | undefined;
	/** From the last `hello`: how long this device was away, if it was. */
	gapMs: number | null;
	/** Epoch ms of the next automatic attempt while reconnecting. */
	retryAt: number | null;
	attempt: number;
	/** The server closed this session's socket because it was stopping: what it kept itself is gone. */
	restarted: boolean;
	/** `forbidden` only: no socket because neod starts nothing for the session's saved server, not because of a policy. */
	heldForServer: boolean;
	/** Connecting only: neod waits for another sign-in to the session's saved server before it signs in for this one. */
	waiting: boolean;
	/** The line to the session's computer broke and no `hello` has come since. */
	lost: boolean;
	/** Keystrokes and paste. Ignored unless this device controls the session. */
	send: (data: string | Uint8Array) => void;
	resize: (cols: number, rows: number) => void;
	takeover: () => void;
	/** Controller becomes a read-only mirror. */
	stepDown: () => void;
	detach: () => void;
	/** Reconnect now, from any state. */
	retry: () => void;
};

type Snapshot = Omit<
	TerminalSocket,
	"send" | "resize" | "takeover" | "stepDown" | "detach" | "retry"
>;

const INITIAL: Snapshot = {
	state: "connecting",
	role: null,
	session: null,
	latencyMs: null,
	moved: null,
	reason: null,
	gone: null,
	exitCode: undefined,
	gapMs: null,
	retryAt: null,
	attempt: 0,
	restarted: false,
	heldForServer: false,
	waiting: false,
	lost: false,
};

const BACKOFF_MS = [1000, 2000, 5000, 10_000];
/** One attach (socket open to `hello`) may take this long; then the page says so and offers "Try again" (P-34). */
export const ATTACH_TIMEOUT_MS = 15_000;
const ATTACH_TIMEOUT_REASON =
	"The session did not answer within 15 seconds. It may still be running on the host.";
/** A wait for another's sign-in ends here: a connection that died meanwhile says nothing, as no ping is sent before `hello`. */
const WAIT_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_REASON =
	"This tab waited 2 minutes for another sign-in to this server and heard nothing more. The session may still be running.";
const PING_MS = 20_000;
/** How long output is held back for the server's `redrawn`; a server that never answers (an older one) must not freeze the screen. */
const REDRAW_WAIT_MS = 5000;
/** How long a hidden page or minimized window still shows output: a quick look at another tab costs no repaint. */
const HIDDEN_GRACE_MS = 10_000;
/** Failed connects in a row (no `hello` in between) before the socket gives up and asks the owner. */
const MAX_ATTEMPTS = 6;
/** How long a reconnect waits for `access.mine` before it goes on with what it has. */
const REFRESH_BOUND_MS = 1500;
const TOO_MANY = "Too many devices are attached to this session.";

/** Close codes that end the connection for good, and what the page says about them. */
const FINAL: Record<number, { state: SocketState; reason?: string }> = {
	[TERMINAL_CLOSE.UNAUTHENTICATED]: { state: "expired" },
	[TERMINAL_CLOSE.FORBIDDEN]: { state: "forbidden" },
	[TERMINAL_CLOSE.TOO_MANY_ATTACHMENTS]: {
		state: "forbidden",
		reason: TOO_MANY,
	},
	[TERMINAL_CLOSE.NO_SESSION]: { state: "missing" },
	[TERMINAL_CLOSE.DETACHED]: { state: "detached" },
	[TERMINAL_CLOSE.REPLACED]: { state: "replaced" },
	[TERMINAL_CLOSE.ENDED]: { state: "ended" },
};

type Controls = {
	send: TerminalSocket["send"];
	resize: TerminalSocket["resize"];
	command: (t: "takeover" | "mirror") => void;
	detach: () => void;
	retry: () => void;
	/** The network policy's answer changed: connect if the socket was held back. */
	recheck: () => void;
	/** False while the page is hidden or the window is minimized: the socket stays open but its output is not written. */
	setActive: (active: boolean) => void;
};

const wsUrl = (
	sessionId: string,
	role: TerminalRole,
	size: { cols: number; rows: number },
) => {
	const device = currentDevice();
	const query = Object.entries({
		device: device.id,
		label: device.label,
		kind: device.kind,
		mode: role,
		cols: size.cols,
		rows: size.rows,
	})
		.map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
		.join("&");
	const scheme = location.protocol === "https:" ? "wss" : "ws";
	return `${scheme}://${location.host}/ws/terminal/${encodeURIComponent(sessionId)}?${query}`;
};

/**
 * The browser end of `/ws/terminal/:sessionId`. Binary frames are terminal I/O, text frames are validated JSON control
 * frames. The server's tmux redraw after every `hello` is authoritative, so the screen is reset then and old output is
 * never replayed into it. A mirror sends no stdin.
 */
export function useTerminalSocket(
	sessionId: string,
	mode: TerminalRole,
	io: SocketIo,
	/**
	 * Asked before every connect: a session whose app needs a 2FA code that is not entered (or ran out) is not connected to, as the
	 * server would refuse the upgrade and the socket would retry into the refusal. Left out: the socket always connects.
	 */
	gate?: SocketGateControl,
): TerminalSocket {
	const queryClient = useQueryClient();
	const [snapshot, setSnapshot] = useState<Snapshot>(INITIAL);
	const ioRef = useRef(io);
	ioRef.current = io;
	const gateRef = useRef(gate);
	gateRef.current = gate;
	const modeRef = useRef(mode);
	const controls = useRef<Controls | null>(null);
	// A hidden page drains xterm's write buffer on throttled timers while the socket keeps delivering, so the backlog grows
	// without bound. While hidden (or minimized) the output is dropped, not written; on return the server repaints the screen.
	// The socket itself stays open: closing it would make the return a new attach, and the network policy looks at those.
	const windowVisible = useWindowVisible();
	const pageVisible = useVisible();
	const active = windowVisible && pageVisible;
	const activeRef = useRef(active);
	activeRef.current = active;

	useEffect(() => {
		const patch = (next: Partial<Snapshot>) =>
			setSnapshot((current) => ({ ...current, ...next }));
		let socket: WebSocket | null = null;
		let live = false;
		let finished = false;
		let role = modeRef.current;
		let size = ioRef.current.getSize();
		let attempt = 0;
		let lastError: string | null = null;
		/** The network policy holds this session back: no socket until the gate says so. */
		let holding = false;
		/** The page is hidden: output is dropped, not written to the terminal. */
		let dropping = !activeRef.current;
		/** Output was dropped since the last repaint: the screen is behind. */
		let stale = false;
		/** A repaint was asked for: the old output is dropped until the server's `redrawn` marks the new screen. */
		let awaitRedraw = false;
		let redrawTimer: ReturnType<typeof setTimeout> | undefined;
		/** The repaint is over (or given up): output is written again. */
		const endAwait = () => {
			awaitRedraw = false;
			clearTimeout(redrawTimer);
			redrawTimer = undefined;
		};
		let pingSentAt = 0;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		/** Counts the drops that look at the policy first: only the latest one may act on its answer. */
		let closes = 0;
		let pingTimer: ReturnType<typeof setInterval> | undefined;
		const encoder = new TextEncoder();

		const sendJson = (frame: object) => {
			if (live) socket?.send(JSON.stringify(frame));
		};
		let attachTimer: ReturnType<typeof setTimeout> | undefined;
		const stopTimers = () => {
			clearTimeout(attachTimer);
			clearTimeout(retryTimer);
			clearInterval(pingTimer);
			retryTimer = pingTimer = undefined;
			endAwait();
		};
		const ping = () => {
			pingSentAt = Date.now();
			sendJson({ t: "ping" });
		};
		const drop = () => {
			const old = socket;
			socket = null;
			live = false;
			if (!old) return;
			old.onopen = old.onmessage = old.onclose = old.onerror = null;
			try {
				old.close(1000);
			} catch {
				// already closed
			}
		};

		const onFrame = (text: string) => {
			let raw: unknown;
			try {
				raw = JSON.parse(text);
			} catch {
				return;
			}
			const parsed = ServerFrame.safeParse(raw);
			if (!parsed.success) return;
			const frame = parsed.data;
			switch (frame.t) {
				case "hello":
					// The server's redraw that follows is the whole screen: nothing is behind any more.
					stale = false;
					endAwait();
					clearTimeout(attachTimer);
					live = true;
					attempt = 0;
					patch({ waiting: false });
					role = frame.role;
					ioRef.current.onReset();
					patch({
						state: "live",
						role: frame.role,
						session: frame.session,
						gapMs: frame.replay.gapMs,
						exitCode: undefined,
						moved: null,
						reason: null,
						retryAt: null,
						attempt: 0,
						lost: false,
					});
					clearInterval(pingTimer);
					ping();
					pingTimer = setInterval(ping, PING_MS);
					return;
				case "role":
					role = frame.role;
					setSnapshot((current) => ({
						...current,
						role: frame.role,
						session: frame.session,
						moved: frame.role === "controller" ? null : current.moved,
					}));
					return;
				case "moved":
					patch({ moved: frame.to });
					return;
				case "waiting":
					// A wait in the queue of a saved password is not a session that does not answer: it has a longer limit of its own,
					// and the usual one starts again after it.
					if (live || !socket) return;
					if (frame.on)
						limitAttach(socket, WAIT_TIMEOUT_MS, WAIT_TIMEOUT_REASON);
					else limitAttach(socket);
					patch({ waiting: frame.on });
					return;
				case "lost":
					patch({ lost: true });
					return;
				case "redrawn":
					// What follows is the repainted screen.
					endAwait();
					ioRef.current.onReset();
					return;
				case "clipboard-history":
					clipboardStore(sessionId).replace(frame.history);
					return;
				case "clipboard":
					clipboardStore(sessionId).push(frame.entry);
					ioRef.current.onClipboard?.(frame.entry, {
						controller: role === "controller",
					});
					return;
				case "clipboard-cleared":
					clipboardStore(sessionId).clear();
					return;
				case "pong":
					patch({ latencyMs: Date.now() - pingSentAt });
					return;
				case "exit":
					// Not final: detaching tmux also ends the PTY. The close code that follows decides.
					patch({ exitCode: frame.code });
					return;
				case "error":
					// An answer to the repaint that is no `redrawn` (a server that does not know it): write output again.
					endAwait();
					lastError = frame.message;
					patch({ reason: frame.message });
			}
		};

		const limitAttach = (
			ws: WebSocket,
			ms = ATTACH_TIMEOUT_MS,
			reason = ATTACH_TIMEOUT_REASON,
		) => {
			clearTimeout(attachTimer);
			attachTimer = setTimeout(() => {
				if (socket !== ws || live) return;
				drop();
				stopTimers();
				patch({ state: "unreachable", reason, retryAt: null, waiting: false });
			}, ms);
		};

		const open = () => {
			const ws = new WebSocket(wsUrl(sessionId, role, size));
			socket = ws;
			ws.binaryType = "arraybuffer";
			lastError = null;
			patch({ waiting: false });
			limitAttach(ws);
			ws.onmessage = (event: MessageEvent) => {
				if (socket !== ws) return;
				if (typeof event.data === "string") onFrame(event.data);
				else if (dropping) stale = true;
				else if (!awaitRedraw)
					ioRef.current.onData(new Uint8Array(event.data as ArrayBuffer));
			};
			ws.onclose = (event: CloseEvent) => {
				if (socket !== ws) return;
				socket = null;
				live = false;
				clearTimeout(attachTimer);
				clearInterval(pingTimer);
				if (finished) return;
				patch({ waiting: false });
				if (event.code === 1001 && event.reason === "server stopping")
					patch({ restarted: true });
				const final = FINAL[event.code];
				if (final) {
					if (final.state === "expired") {
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					}
					patch({
						state: final.state,
						reason: final.reason ?? lastError,
						gone:
							Object.values(TERMINAL_GONE).find(
								(why) => why === event.reason,
							) ?? null,
						heldForServer: false,
						retryAt: null,
					});
					return;
				}
				const giveUp = () => {
					clearTimeout(retryTimer);
					if (attempt >= MAX_ATTEMPTS) {
						patch({
							state: "unreachable",
							reason: lastError ?? (event.reason || null),
							retryAt: null,
						});
						return;
					}
					const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
					attempt += 1;
					patch({
						state: "reconnecting",
						retryAt: Date.now() + (delay ?? 0),
						attempt,
					});
					retryTimer = setTimeout(() => {
						patch({ state: "connecting", retryAt: null });
						connect();
					}, delay);
				};
				const control = gateRef.current;
				if (!control) return giveUp();
				// Say so at once: the status bar must not keep showing "live" while the refresh below is out.
				patch({ state: "reconnecting", retryAt: null });
				const generation = ++closes;
				// A refused upgrade is a bare 1006 to the browser: the policy may simply have changed. Look at what the server says
				// now before retrying into 403s. The look is short and never fails the reconnect: with the server down or the
				// device offline the cache is read as it is.
				const bound = new Promise<void>((resolve) => {
					setTimeout(resolve, REFRESH_BOUND_MS);
				});
				void Promise.race([control.refresh().catch(() => {}), bound]).then(
					() => {
						if (finished || socket || generation !== closes) return;
						const held = gateRef.current?.check();
						if (held && held.state !== "wait") connect();
						else giveUp();
					},
				);
			};
		};

		/** Opens the socket unless the network policy holds this session back (a refusal, or the session list not yet read). */
		const connect = () => {
			const held = gateRef.current?.check() ?? null;
			if (!held) {
				holding = false;
				open();
				return;
			}
			holding = true;
			if (held.state === "wait") {
				patch({ state: "connecting", retryAt: null });
				return;
			}
			patch({
				state: "forbidden",
				reason: held.message,
				heldForServer: held.state === "server",
				retryAt: null,
			});
		};

		controls.current = {
			send(data) {
				if (!live || role !== "controller") return;
				socket?.send(typeof data === "string" ? encoder.encode(data) : data);
			},
			resize(cols, rows) {
				size = { cols, rows };
				if (role === "controller") sendJson({ t: "resize", cols, rows });
			},
			command: (t) => sendJson({ t }),
			detach() {
				sendJson({ t: "detach" });
				finished = true;
				closes += 1;
				stopTimers();
				drop();
				patch({ state: "detached", retryAt: null });
			},
			retry() {
				// A look at the network policy that is still out belongs to the drop before this retry: it must not act on the new socket.
				closes += 1;
				stopTimers();
				drop();
				finished = false;
				attempt = 0;
				patch({ state: "connecting", retryAt: null, attempt: 0, lost: false });
				connect();
			},
			recheck() {
				if (holding && !finished) connect();
			},
			setActive(on) {
				if (on === !dropping) return;
				dropping = !on;
				// Back in front with output missed: have the server repaint (a reconnecting socket gets its hello's redraw anyway).
				if (on && stale && live) {
					stale = false;
					awaitRedraw = true;
					redrawTimer = setTimeout(endAwait, REDRAW_WAIT_MS);
					sendJson({ t: "redraw" });
				}
			},
		};

		setSnapshot(INITIAL);
		const releaseClipboard = retainClipboard(sessionId);
		connect();
		return () => {
			finished = true;
			stopTimers();
			drop();
			controls.current = null;
			releaseClipboard();
		};
	}, [sessionId, queryClient]);

	// What the network policy says changed (the session list arrived, a code was entered): connect if the socket was held back.
	const gateKey = gate?.key;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the key is what says the gate's answer may differ
	useEffect(() => controls.current?.recheck(), [gateKey]);
	// The access policy closed it: attached again once this network may do more (the session itself kept running).
	const refusedByPolicy =
		snapshot.state === "forbidden" && !snapshot.heldForServer;
	useEffect(() => {
		if (!refusedByPolicy) return;
		return onceAllowedMore(() => controls.current?.retry(), { onReturn: true });
	}, [refusedByPolicy]);
	useEffect(() => {
		if (active) {
			controls.current?.setActive(true);
			return;
		}
		const timer = setTimeout(
			() => controls.current?.setActive(false),
			HIDDEN_GRACE_MS,
		);
		return () => clearTimeout(timer);
	}, [active]);

	return {
		...snapshot,
		send: useCallback((data) => controls.current?.send(data), []),
		resize: useCallback(
			(cols, rows) => controls.current?.resize(cols, rows),
			[],
		),
		takeover: useCallback(() => controls.current?.command("takeover"), []),
		stepDown: useCallback(() => controls.current?.command("mirror"), []),
		detach: useCallback(() => controls.current?.detach(), []),
		retry: useCallback(() => controls.current?.retry(), []),
	};
}
