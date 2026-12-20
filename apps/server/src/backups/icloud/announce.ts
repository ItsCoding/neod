import { ICLOUD_ITEM_ID, type ICloudHeadsUp } from "@neo/shared";
import type { NotifyService } from "../../notify/service.js";

// The heads-up before a scheduled iCloud run: every sign-in makes Apple ask the owner to confirm on their devices, so neo says one
// minute ahead that the request that follows is its own. Push only, no account name, nothing secret in the text.

/** One minute: long enough to read the message, short enough that the Apple request is still the one it announced. */
export const ANNOUNCE_MS = 60_000;

export const ANNOUNCE_TITLE = "iCloud backup starts in 1 minute";
export const ANNOUNCE_BODY =
	"Apple will ask you to confirm the sign-in. That request is from neod.";

/**
 * `sent`: at least one device got it. `none`: nobody could be told (no device, or every attempt failed). `off`: the owner switched
 * this message off in Backups › Settings: nothing is said and nothing waits.
 */
export type AnnounceResult = "sent" | "none" | "off";

export interface Announcer {
	send(): Promise<AnnounceResult>;
	/** Whether a message could reach the owner now, for the page: the kind's switch and a device that gets push messages. */
	reach(): ICloudHeadsUp;
	waitMs: number;
	/** Tests: replaces the wait (a fake clock). */
	wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The announcer over a notification service. `send` never throws: a failure to tell is `none`. */
export function createAnnouncer(
	notify: Pick<NotifyService, "send" | "eventOn" | "deviceCount">,
	waitMs = ANNOUNCE_MS,
): Announcer {
	return {
		waitMs,
		reach() {
			try {
				if (!notify.eventOn("icloud.starting")) return "kind-off";
				return notify.deviceCount() > 0 ? "ready" : "no-device";
			} catch {
				return "no-device";
			}
		},
		async send() {
			try {
				if (!notify.eventOn("icloud.starting")) return "off";
				const out = await notify.send(
					{
						key: `icloud.starting:${ICLOUD_ITEM_ID}`,
						kind: "icloud.starting",
						title: ANNOUNCE_TITLE,
						body: ANNOUNCE_BODY,
						href: `/backups/item/${ICLOUD_ITEM_ID}`,
					},
					{ only: "push" },
				);
				return out.delivered > 0 ? "sent" : "none";
			} catch {
				return "none";
			}
		},
	};
}
