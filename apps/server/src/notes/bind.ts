import type { HelperClient } from "@neo/host";
import type { Db } from "../db/open.js";
import { readNotesStorageSettings } from "./storage.js";

// Keeps the bind mount of the Notes folder (helper ops `notes.bind.start` / `notes.bind.stop`) in line with the chosen share.
// The bind is what makes a share usable for the Notes files at all (storage.ts reads it back from the mount table), so it
// is made again whenever it may have gone: at start, after a choice, when the share comes back, and when a root check finds
// it missing (at most once per `minGapMs`).

export interface NotesBindControl {
	/**
	 * Makes the helper's bind match the setting: bound to the chosen share, or removed when none is chosen. Calls that overlap
	 * share one run. Rejects when the helper refuses (the share does not mount, the helper is not running).
	 */
	sync(): Promise<void>;
	/**
	 * Takes the bind down whatever the setting says (used before the choice is changed to "this machine only", so that nothing
	 * is written to the local disk while the old share is still the chosen one). Rejects when the helper cannot unmount it.
	 */
	stop(): Promise<void>;
	/** Asks for a `sync` soon: only when a share is chosen, one at a time, not more often than every `minGapMs`. Never throws. */
	request(): void;
}

export interface NotesBindDeps {
	db: Db;
	helper: Pick<HelperClient, "call">;
	clock: () => number;
	onError?: (what: string, error: unknown) => void;
	minGapMs?: number;
}

export function createNotesBindControl(deps: NotesBindDeps): NotesBindControl {
	const gap = deps.minGapMs ?? 30_000;
	let running: { promise: Promise<void>; share: string | null } | null = null;
	let last = Number.NEGATIVE_INFINITY;

	const sync = (): Promise<void> => {
		const share = readNotesStorageSettings(deps.db).share;
		if (running) {
			if (running.share === share) return running.promise;
			// a run for the share that was chosen before: let it end, then do the current one
			return running.promise.catch(() => {}).then(sync);
		}
		last = deps.clock();
		const promise =
			share === null
				? deps.helper.call("notes.bind.stop", {}).then(() => undefined)
				: deps.helper.call("notes.bind.start", { share }).then(() => undefined);
		const mine = { promise, share };
		running = mine;
		const done = () => {
			if (running === mine) running = null;
		};
		promise.then(done, done);
		return promise;
	};

	return {
		sync,
		async stop() {
			// a run in progress ends first, so that a start cannot land after the stop
			if (running) await running.promise.catch(() => {});
			last = deps.clock();
			await deps.helper.call("notes.bind.stop", {});
		},
		request() {
			if (running) return;
			if (readNotesStorageSettings(deps.db).share === null) return;
			if (deps.clock() - last < gap) return;
			sync().catch((error) =>
				deps.onError?.(
					"the Notes folder of the NAS share could not be mounted",
					error,
				),
			);
		},
	};
}
