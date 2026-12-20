import { useEffect } from "react";
import { trpcClient } from "@/lib/trpc";

/** The open tab tells the server it is still there: any request keeps the session from going idle, this one is the quiet-tab fallback. */
export const HEARTBEAT_MS = 60_000;

/**
 * Calls `auth.ping` every minute while `active` (the desktop is signed in; not while the lock screen is up). A 401 answer is heard
 * by the shared client's signed-out link, which is what shows the lock screen; any other failure waits for the next beat.
 */
export function useHeartbeat(active: boolean) {
	useEffect(() => {
		if (!active) return;
		const beat = setInterval(() => {
			void (async () => {
				try {
					await trpcClient.auth.ping.query();
				} catch {
					// Server down for a moment: the next beat tries again.
				}
			})();
		}, HEARTBEAT_MS);
		return () => clearInterval(beat);
	}, [active]);
}
