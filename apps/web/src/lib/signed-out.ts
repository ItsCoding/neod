import type { AppRouter } from "@neo/server";
import type { TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { useSyncExternalStore } from "react";
import { neoCode } from "@/lib/errors";

/**
 * Calls whose UNAUTHENTICATED answer is not "your session ended": a wrong password, an unknown challenge, the first-run token.
 * Every other call that answers UNAUTHENTICATED (idle end, expiry, another network, a revoked device) means the owner is signed out.
 */
const SIGN_IN_CALLS: ReadonlySet<string> = new Set([
	"auth.setup",
	"auth.login",
	"auth.loginTotp",
	"auth.passkeyOptions",
	"auth.loginPasskey",
	"auth.approval",
	"auth.status",
	"auth.me",
]);

type Listener = (message: string) => void;
const listeners = new Set<Listener>();

/** `listener` hears (with the server's sentence) every call that was refused because the session is gone, until the returned function is called. */
export function onSignedOut(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Tells every listener that a call was refused because the session is gone (the link does; so does a test). */
export function announceSignedOut(message: string): void {
	for (const listener of [...listeners]) listener(message);
}

/** Tells the listeners when any call of a signed-in page answers 401; the failure itself goes on to the caller unchanged. */
export const signedOutLink: TRPCLink<AppRouter> = () => {
	return ({ op, next }) =>
		observable((observer) => {
			const subscription = next(op).subscribe({
				next: (value) => observer.next(value),
				error: (error) => {
					if (
						neoCode(error) === "UNAUTHENTICATED" &&
						!SIGN_IN_CALLS.has(op.path)
					)
						announceSignedOut(error.message);
					observer.error(error);
				},
				complete: () => observer.complete(),
			});
			return () => subscription.unsubscribe();
		});
};

/**
 * What covers the desktop right now: `signed-out` (the session ended, the sign-in is over the desktop), `checking` (a page restored
 * from the back/forward cache, until the server confirms its session) or nothing. The auth gate sets it; a status that reads
 * "Connection lost" while the desktop is signed out reads this instead and says "Signed out".
 */
export type Cover = "signed-out" | "checking" | null;
let cover: Cover = null;
const coverListeners = new Set<() => void>();

export function setCover(next: Cover): void {
	if (cover === next) return;
	cover = next;
	for (const listener of [...coverListeners]) listener();
}

/**
 * Whether a cover is over the desktop right now, for the page's own event listeners (which cannot use the hook): keys typed into
 * the cover's sign-in reach `document` listeners like any other, and the desktop's shortcuts must not act on them.
 */
export function coverUp(): boolean {
	return cover !== null;
}

export function useCover(): Cover {
	return useSyncExternalStore(
		(listener) => {
			coverListeners.add(listener);
			return () => {
				coverListeners.delete(listener);
			};
		},
		() => cover,
		() => null,
	);
}
