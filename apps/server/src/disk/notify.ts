import type { AttentionItem } from "@neo/shared";
import type { NotifyEvent } from "../notify/service.js";

// Home's items for drives and data disks become messages (the same conditions, so Home and a message never disagree): a
// failing drive at once, early wear by e-mail alone with a reminder a week later, and a data disk that is gone once it has
// been gone for two minutes (a cable that is moved says nothing).

const MISSING_AFTER_MS = 2 * 60_000;
const WEEK_MS = 7 * 24 * 3_600_000;

export interface DiskNotifyOptions {
	/** The items of the drives' health and of the data disks, as Home has them now. */
	items: () => AttentionItem[];
	notify: {
		reconcile(events: NotifyEvent[], opts?: { prefix?: string }): Promise<void>;
	};
	clock: () => number;
	/** How often they are looked at (default 1 minute). */
	tickMs?: number;
	/** The first look after start (default 1 minute, when drives and disks have been read once). */
	startMs?: number;
	onError?: (what: string, error: unknown) => void;
}

export function attachDiskNotify(options: DiskNotifyOptions): {
	detach(): void;
	look(): Promise<void>;
} {
	/** When each data disk was first seen gone, by its place. */
	const gone = new Map<string, number>();
	let looking: Promise<void> = Promise.resolve();

	async function evaluate(): Promise<void> {
		const now = options.clock();
		const events: NotifyEvent[] = [];
		const still = new Set<string>();
		for (const item of options.items()) {
			const [, kind, about] = /^([a-z-]+):(.+)$/.exec(item.id) ?? [];
			if (!kind || !about) continue;
			const message = {
				title: item.title.slice(0, 150),
				body: item.detail.slice(0, 500),
				href: item.href ?? "/disk/drives",
			};
			if (kind === "drive-failing")
				events.push({
					key: `disk.failing:${about}`,
					kind: "disk.failing",
					...message,
				});
			else if (kind === "drive-warning" || kind === "drive-short-life")
				events.push({
					key: `disk.wear:${about}`,
					kind: "disk.wear",
					...message,
					only: "email",
					remindMs: WEEK_MS,
				});
			else if (
				kind === "data-disk-missing" ||
				kind === "data-disk-failed" ||
				kind === "data-disk-wrong" ||
				kind === "data-disk-errors"
			) {
				still.add(about);
				const since = gone.get(about) ?? now;
				gone.set(about, since);
				if (now - since >= MISSING_AFTER_MS)
					events.push({
						key: `disk.missing:${about}`,
						kind: "disk.missing",
						...message,
					});
			}
		}
		for (const slot of gone.keys()) if (!still.has(slot)) gone.delete(slot);
		await options.notify.reconcile(events, { prefix: "disk." });
	}

	const look = (): Promise<void> => {
		const next = looking.then(evaluate);
		looking = next.catch((error) => options.onError?.("notifications", error));
		return looking;
	};
	const first = setTimeout(() => void look(), options.startMs ?? 60_000);
	first.unref?.();
	const tick = setInterval(() => void look(), options.tickMs ?? 60_000);
	tick.unref?.();
	return {
		detach() {
			clearTimeout(first);
			clearInterval(tick);
		},
		look,
	};
}
