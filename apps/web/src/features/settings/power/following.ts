import type { HostPowerAction, PowerRun } from "@neo/shared";
import { useSyncExternalStore } from "react";
import { trpcClient } from "@/lib/trpc";

// This server is about to go down because of a run this browser started or saw. It is remembered outside the pages: the dialog may be
// closed and another app opened while the machines shut down, and the page still has to say what happens when the server is gone.

export interface Followed {
	id: string;
	name: string;
	action: HostPowerAction;
	/** `instance` of the neod that goes away, by its `/healthz`; null while it is not known. */
	instance: string | null;
	/** What was said first in the dialog: how it is switched on again. */
	where: string | null;
	/** Its next start waits for the password of the system disk. */
	unlock: { page: string | null; node: string | null } | null;
}

let followed: Followed | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => void listeners.delete(listener);
};
const current = () => followed;

function set(next: Followed | null) {
	followed = next;
	for (const listener of [...listeners]) listener();
}

export const useFollowed = (): Followed | null =>
	useSyncExternalStore(subscribe, current);

export const letGo = (id: string): void => {
	if (followed?.id === id) set(null);
};

/** For tests. */
export const resetFollowed = (): void => set(null);

/** `instance` of the neod that answers now; null when none does. */
export async function askInstance(): Promise<string | null> {
	try {
		const answer = await fetch("/healthz", { cache: "no-store" });
		const body = (await answer.json()) as { instance?: unknown };
		return answer.ok && typeof body.instance === "string"
			? body.instance
			: null;
	} catch {
		return null;
	}
}

/** Follows a run that stops this server. One of another computer needs nothing: this server stays. */
export function follow(run: PowerRun): void {
	if (run.box !== "local" || run.state !== "running" || followed?.id === run.id)
		return;
	const { id, name, action } = run;
	set({ id, name, action, instance: null, where: null, unlock: null });
	// asked now: later nobody answers
	const add = (more: Partial<Followed>) => {
		if (followed?.id === id) set({ ...followed, ...more });
	};
	void askInstance().then((instance) => add({ instance }));
	void trpcClient.ops.power.impact
		.query({ box: "local", action })
		.then((impact) =>
			add({ where: impact.notes[0]?.text ?? null, unlock: impact.unlock }),
		)
		.catch(() => {});
}
