import { CONSOLE_CLOSE, type Keymap } from "@neo/shared";
import type RfbModule from "@novnc/novnc";
import { useQueryClient } from "@tanstack/react-query";
import {
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { onceAllowedMore } from "@/lib/allowed-more";
import { errorText } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";
import {
	byteLength,
	clipboardSupported,
	MAX_CLIPBOARD_BYTES,
	writeLocalClipboard,
} from "./clipboard";
import {
	claimConsole,
	claimConsoleEvicting,
	MAX_CONNECTED_CONSOLES,
	releaseConsole,
} from "./console-slots";
import { type KeySpec, textToKeys } from "./keys";

// noVNC 1.7 is ESM and has a top-level await (an H.264 decode probe in core/util/browser.js). It is loaded when the first console
// connects, not with the page: a static import would make that probe part of the entry's module graph, and every page load
// (desktop, PWA, each app) would wait for it, and stay blank if it ever threw.
type RFB = RfbModule;
let rfbClass: Promise<typeof RfbModule> | null = null;
const loadRfb = (): Promise<typeof RfbModule> => {
	rfbClass ??= import("@novnc/novnc").then((module) => module.default);
	// a failed load (offline, a chunk that is gone) is tried again by the next connect
	rfbClass.catch(() => {
		rfbClass = null;
	});
	return rfbClass;
};

export type ConsoleState =
	| "connecting"
	| "live"
	| "reconnecting"
	/** 4401: the sign-in is gone; the auth gate sends the page to /login. */
	| "expired"
	/** 4403 and 4429: the server refused; `reason` says why. */
	| "forbidden"
	/** 4409 and 4410: the machine is not running (any more). */
	| "stopped"
	/** Too many attempts failed, or the ticket could not be fetched. `retry()` tries again. */
	| "error"
	/**
	 * Disconnected on purpose (desktop): the window was minimized or hidden for a while, or too many consoles are
	 * connected. `frame` is the last picture; `retry()` connects again.
	 */
	| "paused";

export interface TypeResult {
	/** Characters typed. */
	sent: number;
	/** Characters this layout cannot type (not sent). */
	unsupported: string[];
}

export interface VncControls {
	state: ConsoleState;
	/** The server's words for a refusal. */
	reason: string | null;
	/** The last picture of the screen (a data URL) while the console is paused; null otherwise. */
	frame: string | null;
	/** Epoch ms of the next automatic attempt while reconnecting. */
	retryAt: number | null;
	/** Attach the noVNC canvas to this element. */
	containerRef: RefObject<HTMLDivElement | null>;
	sendCtrlAltDel(): void;
	sendKeys(keys: KeySpec[]): void;
	/** Types text as keystrokes (`rfb.sendKey(keysym, null)`: QEMU maps them through the VM's keymap). */
	typeText(text: string, layout: Keymap): Promise<TypeResult>;
	clipboard: {
		supported: boolean;
		/** Local clipboard text to the guest (secure context only). */
		push(text: string): void;
		/** Guest cut text; returns the unsubscribe function. */
		onText(cb: (text: string) => void): () => void;
	};
	scale: boolean;
	setScale(on: boolean): void;
	fullscreen(): void;
	focus(): void;
	/** Connect again now, from any state. */
	retry(): void;
}

const BACKOFF_MS = [1000, 2000, 5000, 10_000];
/** One connect attempt (ticket, socket, first picture) may take this long before the view gives up and offers "Try again". */
export const CONNECT_TIMEOUT_MS = 15_000;
const TIMEOUT_REASON =
	"The console did not answer within 15 seconds. The machine itself may still be starting.";
/** A window that is minimized or hidden this long disconnects its console (desktop spec section 4). */
export const PAUSE_AFTER_MS = 10_000;
const HIDDEN_REASON = "The window was minimized, so the console disconnected.";
const LIMIT_REASON = `At most ${MAX_CONNECTED_CONSOLES} consoles stay connected. Connecting this one disconnects the oldest.`;
const EVICTED_REASON = `This console disconnected to free a slot: at most ${MAX_CONNECTED_CONSOLES} stay connected.`;

/** The picture on the canvas as a small JPEG, or null when there is none to take. */
function takeFrame(container: HTMLElement | null): string | null {
	const canvas = container?.querySelector("canvas");
	if (!canvas) return null;
	try {
		return canvas.toDataURL("image/jpeg", 0.6);
	} catch {
		return null;
	}
}

/** States in which the connection is over for good (until the owner acts), so nothing is left to pause. */
const SETTLED: ReadonlySet<ConsoleState> = new Set([
	"expired",
	"forbidden",
	"stopped",
	"error",
	"paused",
]);
/** Failed connects in a row (never live in between) before the view gives up and asks the owner. */
const MAX_ATTEMPTS = 6;
const KEY_BATCH = 64;

/** What a close code means for the view. A code that is not here is a dropped connection and is retried. */
const FINAL: Record<number, { state: ConsoleState; reason?: string }> = {
	[CONSOLE_CLOSE.UNAUTHENTICATED]: { state: "expired" },
	[CONSOLE_CLOSE.FORBIDDEN]: { state: "forbidden" },
	[CONSOLE_CLOSE.BUSY]: { state: "forbidden" },
	[CONSOLE_CLOSE.NOT_RUNNING]: { state: "stopped" },
	[CONSOLE_CLOSE.ENDED]: { state: "stopped" },
	[CONSOLE_CLOSE.NO_MACHINE]: { state: "stopped" },
};

const wsUrl = (path: string) =>
	`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;

const messageOf = (cause: unknown): string =>
	errorText(cause, "The console is not available");

/** The tRPC error code of a failed call (`data.neoCode` is the NeoError's, `data.code` the HTTP one). */
function codeOf(cause: unknown): string | undefined {
	const data = (cause as { data?: { neoCode?: string; code?: string } }).data;
	return data?.neoCode ?? data?.code;
}

/**
 * The browser end of `/ws/console/:name`. It asks for a one-time ticket, opens the WebSocket itself (so it sees the
 * close code, which noVNC does not report) and hands it to noVNC. State machine like the terminal socket: 4401 expired,
 * 4403 and 4429 forbidden with the server's words, 4409 and 4410 stopped, anything else reconnects
 * (1, 2, 5, 10 s) with a new ticket each time.
 */
export function useVnc(
	machine: string,
	options: { viewOnly?: boolean; expectRunning?: boolean } = {},
): VncControls {
	const queryClient = useQueryClient();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const rfbRef = useRef<RFB | null>(null);
	const retryRef = useRef<() => void>(() => {});
	/** Disconnects on purpose (hidden window, lost slot) and keeps the last picture. */
	const pauseRef = useRef<(why: "hidden" | "limit", reason: string) => void>(
		() => {},
	);
	/** The console paused because its window was hidden: it connects again by itself when the window is back. */
	const pausedByHidden = useRef(false);
	const slot = useRef(Symbol("console"));
	const visible = useWindowVisible();
	const listeners = useRef(new Set<(text: string) => void>());
	const viewOnly = useRef(options.viewOnly === true);
	viewOnly.current = options.viewOnly === true;
	/**
	 * The page says the machine runs. Then a "not running" answer is the server catching up with a start the page
	 * already saw (not a stop), and the view asks again with the usual backoff instead of giving up at once.
	 */
	const expectRunning = useRef(options.expectRunning === true);
	expectRunning.current = options.expectRunning === true;
	const scaleRef = useRef(true);
	const [scale, setScaleState] = useState(true);
	const [snapshot, setSnapshot] = useState<{
		state: ConsoleState;
		reason: string | null;
		retryAt: number | null;
		frame: string | null;
	}>({ state: "connecting", reason: null, retryAt: null, frame: null });
	const stateRef = useRef<ConsoleState>("connecting");
	stateRef.current = snapshot.state;

	useEffect(() => {
		let alive = true;
		let attempt = 0;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		/** Gives one connect attempt `CONNECT_TIMEOUT_MS`; every state but "connecting" ends it. */
		let connectTimer: ReturnType<typeof setTimeout> | undefined;
		let ws: WebSocket | null = null;
		let generation = 0;
		const key = slot.current;
		const patch = (next: Partial<typeof snapshot>) => {
			if (next.state && next.state !== "connecting") clearTimeout(connectTimer);
			setSnapshot((current) => ({ ...current, ...next }));
		};
		const pause = (why: "hidden" | "limit", reason: string) => {
			generation += 1;
			clearTimeout(retryTimer);
			const frame = takeFrame(containerRef.current);
			dropSocket();
			releaseConsole(key);
			pausedByHidden.current = why === "hidden";
			patch({ state: "paused", reason, retryAt: null, frame });
		};
		pauseRef.current = pause;

		const dropSocket = () => {
			const old = rfbRef.current;
			rfbRef.current = null;
			try {
				old?.disconnect();
			} catch {
				// already gone
			}
			if (ws) {
				try {
					ws.close(1000);
				} catch {
					// already closed
				}
				ws = null;
			}
			// noVNC leaves its canvas in the container
			containerRef.current?.replaceChildren();
		};

		const fail = (code: number, reasonText: string) => {
			const final = FINAL[code];
			const catchingUp =
				code === CONSOLE_CLOSE.NOT_RUNNING && expectRunning.current;
			if (final && !catchingUp) {
				if (final.state === "expired")
					void queryClient.invalidateQueries({ queryKey: meQueryKey });
				patch({
					state: final.state,
					reason: final.reason ?? (reasonText || null),
					retryAt: null,
				});
				return;
			}
			if (attempt >= MAX_ATTEMPTS) {
				patch({ state: "error", reason: reasonText || null, retryAt: null });
				return;
			}
			const delay =
				BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 10_000;
			attempt += 1;
			patch({ state: "reconnecting", retryAt: Date.now() + delay });
			retryTimer = setTimeout(() => {
				patch({ state: "connecting", retryAt: null });
				void open();
			}, delay);
		};

		const open = async (evict = false) => {
			const mine = ++generation;
			dropSocket();
			// A console that has not shown the screen after 15 s says so and offers "Try again" (P-34).
			clearTimeout(connectTimer);
			connectTimer = setTimeout(() => {
				if (mine !== generation) return;
				generation += 1;
				dropSocket();
				releaseConsole(key);
				patch({ state: "error", reason: TIMEOUT_REASON, retryAt: null });
			}, CONNECT_TIMEOUT_MS);
			// At most MAX_CONNECTED_CONSOLES stay connected; connecting on purpose takes the oldest one's slot.
			const evicted = () => pause("limit", EVICTED_REASON);
			if (evict) claimConsoleEvicting(key, evicted);
			else if (!claimConsole(key, evicted)) {
				pausedByHidden.current = false;
				patch({ state: "paused", reason: LIMIT_REASON, retryAt: null });
				return;
			}
			let url: string;
			let Rfb: typeof RfbModule;
			try {
				const ticket = await trpcClient.machines.console.ticket.mutate({
					name: machine,
				});
				url = wsUrl(ticket.url);
				Rfb = await loadRfb();
			} catch (cause) {
				if (!alive || mine !== generation) return;
				const code = codeOf(cause);
				if (code === "UNAUTHENTICATED" || code === "UNAUTHORIZED")
					return fail(CONSOLE_CLOSE.UNAUTHENTICATED, "");
				if (code === "FORBIDDEN")
					return patch({
						state: "forbidden",
						reason: messageOf(cause),
						retryAt: null,
					});
				if (code === "CONFLICT" && expectRunning.current)
					return fail(CONSOLE_CLOSE.NOT_RUNNING, messageOf(cause));
				if (code === "CONFLICT" || code === "NOT_FOUND")
					return patch({
						state: "stopped",
						reason: messageOf(cause),
						retryAt: null,
					});
				return fail(1006, messageOf(cause));
			}
			const target = containerRef.current;
			if (!alive || mine !== generation || !target) return;
			const socket = new WebSocket(url, ["binary"]);
			ws = socket;
			socket.binaryType = "arraybuffer";
			// Registered before noVNC's own handlers, so the close code is known when noVNC reports the disconnect.
			socket.addEventListener("close", (event) => {
				if (mine !== generation) return;
				ws = null;
				try {
					rfbRef.current?.disconnect();
				} catch {
					// already gone
				}
				rfbRef.current = null;
				fail(event.code, event.reason);
			});
			const rfb = new Rfb(target, socket, { wsProtocols: ["binary"] });
			rfbRef.current = rfb;
			rfb.scaleViewport = scaleRef.current;
			rfb.resizeSession = false;
			rfb.qualityLevel = 6;
			rfb.viewOnly = viewOnly.current;
			rfb.addEventListener("connect", () => {
				if (mine !== generation) return;
				attempt = 0;
				patch({ state: "live", reason: null, retryAt: null, frame: null });
			});
			rfb.addEventListener("clipboard", (event) => {
				if (mine !== generation) return;
				const text = (event as CustomEvent<{ text: string }>).detail.text;
				// The guest may only replace what the owner copied while the owner is working in the console (it has
				// focus); a program in the guest cannot overwrite the clipboard silently from a tab left in the background.
				if (target.contains(document.activeElement))
					void writeLocalClipboard(text);
				for (const cb of listeners.current) cb(text);
			});
			rfb.addEventListener("credentialsrequired", () => {
				if (mine !== generation) return;
				patch({
					state: "error",
					reason:
						"The machine's console asks for a password, which neod does not support",
				});
				generation += 1;
				dropSocket();
			});
		};

		retryRef.current = () => {
			clearTimeout(retryTimer);
			clearTimeout(connectTimer);
			attempt = 0;
			pausedByHidden.current = false;
			patch({ state: "connecting", reason: null, retryAt: null });
			void open(true);
		};
		setSnapshot({
			state: "connecting",
			reason: null,
			retryAt: null,
			frame: null,
		});
		// Started after the effect has settled: React's StrictMode runs the effect, its cleanup and the effect again, and the
		// first run must not mint a ticket (one ticket per connect, P-34).
		queueMicrotask(() => {
			if (alive) void open();
		});
		return () => {
			alive = false;
			generation += 1;
			clearTimeout(retryTimer);
			clearTimeout(connectTimer);
			dropSocket();
			releaseConsole(key);
		};
	}, [machine, queryClient]);

	// The connection is over for good (or paused): the slot is free for another console.
	useEffect(() => {
		if (SETTLED.has(snapshot.state)) releaseConsole(slot.current);
	}, [snapshot.state]);

	// Refused: connected again once this network may do more.
	useEffect(() => {
		if (snapshot.state !== "forbidden") return;
		return onceAllowedMore(() => retryRef.current(), { onReturn: true });
	}, [snapshot.state]);

	// A window that stays minimized or hidden disconnects its console after a while and connects again when it is
	// shown (a fresh ticket). In the classic view `visible` is always true.
	useEffect(() => {
		if (visible) {
			if (pausedByHidden.current) {
				pausedByHidden.current = false;
				retryRef.current();
			}
			return;
		}
		const timer = setTimeout(() => {
			if (!SETTLED.has(stateRef.current))
				pauseRef.current("hidden", HIDDEN_REASON);
		}, PAUSE_AFTER_MS);
		return () => clearTimeout(timer);
	}, [visible]);

	useEffect(() => {
		if (rfbRef.current) rfbRef.current.viewOnly = options.viewOnly === true;
	}, [options.viewOnly]);

	const sendKeys = useCallback((keys: KeySpec[]) => {
		const rfb = rfbRef.current;
		if (!rfb || viewOnly.current) return;
		for (const key of keys) rfb.sendKey(key.keysym, key.code, key.down);
	}, []);

	const api = useMemo(
		() => ({
			sendCtrlAltDel: () => {
				if (!viewOnly.current) rfbRef.current?.sendCtrlAltDel();
			},
			typeText: async (text: string, layout: Keymap): Promise<TypeResult> => {
				const { keysyms, unsupported } = textToKeys(text, layout);
				const rfb = rfbRef.current;
				if (!rfb || viewOnly.current) return { sent: 0, unsupported };
				let sent = 0;
				for (const keysym of keysyms) {
					// keysym only: QEMU turns it into the keys of the VM's keymap
					rfb.sendKey(keysym, null);
					sent += 1;
					if (sent % KEY_BATCH === 0)
						await new Promise((done) => setTimeout(done, 0));
				}
				return { sent, unsupported };
			},
			clipboard: {
				supported: clipboardSupported(),
				push: (text: string) => {
					if (
						clipboardSupported() &&
						!viewOnly.current &&
						byteLength(text) <= MAX_CLIPBOARD_BYTES
					)
						rfbRef.current?.clipboardPasteFrom(text);
				},
				onText: (cb: (text: string) => void) => {
					listeners.current.add(cb);
					return () => void listeners.current.delete(cb);
				},
			},
			setScale: (on: boolean) => {
				scaleRef.current = on;
				setScaleState(on);
				if (rfbRef.current) rfbRef.current.scaleViewport = on;
			},
			fullscreen: () => {
				void containerRef.current?.requestFullscreen?.().catch(() => {});
			},
			focus: () => rfbRef.current?.focus(),
			retry: () => retryRef.current(),
		}),
		[],
	);

	return { ...snapshot, containerRef, sendKeys, scale, ...api };
}
