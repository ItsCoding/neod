/**
 * The pure rules of the WebView (spec 5.4, 5.6, 5.8): the exact frame attributes, which postMessage is believed, how often
 * a frame may ask for a new ticket, and when it is called unreachable. No DOM, no network.
 */

/**
 * No `allow-top-navigation*`: an app can never navigate the desktop away. `allow-scripts` together with
 * `allow-same-origin` is safe only because the frame is always another origin than the panel (`frameCheck`).
 */
export const FRAME_SANDBOX =
	"allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
/** Clipboard read, camera, microphone and the rest stay off. */
export const FRAME_ALLOW = "clipboard-write; fullscreen";
export const FRAME_REFERRER_POLICY = "no-referrer";

/** No `load` within this time: the browser cannot reach the app from where it is (DNS or routing), spec 5.6. */
export const WATCHDOG_MS = 15_000;

/** The one message the 401 page of the listener posts (spec 5.4 step 5). */
export const AUTH_SIGNAL = "neo-svc-auth";

/**
 * Whether a `message` event is the grant-expired signal of *this* frame: it must come from the frame's own window, from
 * the app's exact origin, and carry exactly `{ type: "neo-svc-auth" }`. Anything else is ignored: a fake message from
 * another frame or window gets nothing, and the only effect of a real one is a new ticket for that app itself.
 */
export function isAuthSignal(
	event: { source: unknown; origin: string; data: unknown },
	frameWindow: unknown,
	origin: string,
): boolean {
	if (frameWindow === null || frameWindow === undefined) return false;
	if (event.source !== frameWindow) return false;
	if (event.origin !== origin) return false;
	const data = event.data;
	if (typeof data !== "object" || data === null || Array.isArray(data))
		return false;
	const keys = Object.keys(data);
	return (
		keys.length === 1 &&
		keys[0] === "type" &&
		(data as { type: unknown }).type === AUTH_SIGNAL
	);
}

/** Waits before the 1st, 2nd and 3rd ticket within the window: a grant that keeps being refused must not loop for ever. */
export const RETICKET_DELAYS_MS = [0, 1_500, 4_000] as const;
export const RETICKET_WINDOW_MS = 60_000;

export type Reticket = { allowed: true; delayMs: number } | { allowed: false };

/** At most `RETICKET_DELAYS_MS.length` re-tickets per `RETICKET_WINDOW_MS`, each with a longer wait (M5 carry-over m10). */
export function createReticketLimiter(now: () => number = Date.now) {
	let stamps: number[] = [];
	return {
		next(): Reticket {
			const t = now();
			stamps = stamps.filter((s) => t - s < RETICKET_WINDOW_MS);
			const delay = RETICKET_DELAYS_MS[stamps.length];
			if (delay === undefined) return { allowed: false };
			stamps.push(t);
			return { allowed: true, delayMs: delay };
		},
		reset() {
			stamps = [];
		},
	};
}

export type FrameState =
	/** Asking the server for the ticket URL. */
	| { kind: "opening" }
	/** The frame is loading (the watchdog runs). */
	| { kind: "loading" }
	| { kind: "ready" }
	/** No `load` in time: this browser cannot reach the app. */
	| { kind: "unreachable" }
	/** The frame check failed: the address is not one of neo's own names, or it is on another site than the panel. */
	| { kind: "blocked"; reason: "cross-site" | "unsafe" }
	/** The grant was refused again and again. */
	| { kind: "signin-failed" }
	| { kind: "error"; message: string }
	| { kind: "too-many" }
	/** The server knows the Docker stack behind the app is not running: no ticket is asked, no frame made. */
	| { kind: "stopped" }
	| { kind: "gone" };
