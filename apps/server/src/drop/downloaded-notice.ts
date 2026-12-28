import type { NotifyService } from "../notify/service.js";

/** One message per link in this time, however often the link is used: whoever holds a link must not be able to flood a phone. */
const EVERY_MS = 60 * 60_000;

export interface DownloadedNoticeDeps {
	notify: Pick<NotifyService, "send" | "eventOn">;
	clock: () => number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

/**
 * Tells the owner's devices that the file of a link was downloaded, when the owner asked for it (Drop > Settings, off at first).
 * Push only. It never throws and nothing waits for it: the guest has the file already.
 */
export function createDownloadedNotice(deps: DownloadedNoticeDeps) {
	const told = new Map<string, number>();
	return async (link: { id: string; title: string }): Promise<void> => {
		try {
			if (!deps.notify.eventOn("drop.downloaded")) return;
			const now = deps.clock();
			for (const [id, at] of told) if (now - at >= EVERY_MS) told.delete(id);
			if (told.has(link.id)) return;
			// before the message goes out: two downloads that end together are one message
			told.set(link.id, now);
			const { delivered } = await deps.notify.send(
				{
					key: `drop.downloaded:${link.id}`,
					kind: "drop.downloaded",
					title: "Downloaded from your link",
					body: `${link.title} was downloaded.`,
					href: "/drop/links",
				},
				{ only: "push" },
			);
			// no device gets push messages, or none could be reached: nothing was said
			if (delivered === 0) told.delete(link.id);
		} catch (error) {
			deps.log?.("drop: the message about a download could not be sent", {
				code: (error as { code?: string }).code ?? "unknown",
			});
		}
	};
}
