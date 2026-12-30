import type { AttentionItem } from "@neo/shared";
import type { NotifyEvent } from "../notify/service.js";

// Home's "is not running" items of services become messages, from the same conditions, once a service has been down for two minutes
// (an update that restarts it says nothing). One that only has problems stays on Home.

const DOWN_AFTER_MS = 2 * 60_000;

export interface ServiceNotifyOptions {
	items: () => AttentionItem[];
	notify: {
		reconcile(events: NotifyEvent[], opts?: { prefix?: string }): Promise<void>;
	};
	clock: () => number;
	tickMs?: number;
	onError?: (what: string, error: unknown) => void;
}

export function attachServiceNotify(options: ServiceNotifyOptions): {
	detach(): void;
	look(): Promise<void>;
} {
	/** When each one was first seen down. */
	const since = new Map<string, number>();
	let looking: Promise<void> = Promise.resolve();

	async function evaluate(): Promise<void> {
		const now = options.clock();
		const down = options
			.items()
			.filter((item) => item.id.startsWith("service-down:"));
		const ids = new Set(down.map((item) => item.id));
		for (const id of since.keys()) if (!ids.has(id)) since.delete(id);
		const events: NotifyEvent[] = [];
		for (const item of down) {
			const first = since.get(item.id) ?? now;
			since.set(item.id, first);
			if (now - first < DOWN_AFTER_MS) continue;
			events.push({
				key: `service.down:${item.id.slice("service-down:".length)}`,
				kind: "service.down",
				title: item.title.slice(0, 150),
				body: item.detail.slice(0, 500),
				href: item.href ?? "/settings/power",
			});
		}
		await options.notify.reconcile(events, { prefix: "service." });
	}

	const look = (): Promise<void> => {
		const next = looking.then(evaluate);
		looking = next.catch((error) =>
			options.onError?.("the messages about services", error),
		);
		return looking;
	};
	const tick = setInterval(() => void look(), options.tickMs ?? 30_000);
	tick.unref?.();
	return { detach: () => clearInterval(tick), look };
}
