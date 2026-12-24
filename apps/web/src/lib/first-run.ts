import { redirect } from "@tanstack/react-router";
import { isLoggedOut } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";

/** A guard holds the page blank while it waits, sign-in button included: a call that hangs counts as one that failed. */
export const LIMIT_MS = 3000;

function inTime<T>(call: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timeout")), LIMIT_MS);
		call.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/** Whether the server still has no owner. Null when the status cannot be read, so the page renders as before. */
async function needsSetup(): Promise<boolean | null> {
	try {
		return (await inTime(trpcClient.auth.status.query())).needsSetup;
	} catch {
		return null;
	}
}

/** Whether this browser has a live session. A call that fails says nothing: the sign-in page then renders as before. */
async function hasSession(): Promise<boolean> {
	try {
		return Boolean(await inTime(trpcClient.auth.me.query()));
	} catch {
		return false;
	}
}

/**
 * `/login` on a fresh install goes to `/setup`, the only page that can make the owner; for a visitor who is signed in already it
 * goes to `/` (the form would only make a second session). A page that has just logged out on purpose is shown the form even if
 * the server was slow to end the session: the sign-in is the way out of that state.
 */
export async function loginGuard() {
	if ((await needsSetup()) === true) throw redirect({ to: "/setup" });
	if (!isLoggedOut() && (await hasSession())) throw redirect({ to: "/" });
}

/** `/setup` is gone once an owner exists, so it goes to `/login` instead of allowing a second owner. */
export async function setupGuard() {
	if ((await needsSetup()) === false) throw redirect({ to: "/login" });
}
