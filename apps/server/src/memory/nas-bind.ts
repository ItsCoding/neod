import type { HelperClient } from "@neo/host";
import { MEMORY_NAS_PATH, type MountName } from "@neo/shared";

// Keeps the helper's bind of `<share>/<box>/memory` onto the one path neo writes Memory's files at (helper ops
// `memory.bind.start` / `memory.bind.stop`, helper/memory-bind.ts), as `notes/bind.ts` does for Notes. neo.service cannot
// write a share under /mnt/neo that was mounted before it started. The path is root's and empty while nothing is bound, so a
// missing bind can never send a file to neod's disk (location.ts also asks for the mark file).

export interface MemoryNasBind {
	readonly path: string;
	/**
	 * Makes the bind be there. Asks the helper once per share and folder; `again` asks although this process believes it is
	 * bound (the share was away, and the bind goes with it).
	 */
	ensure(
		share: MountName,
		box: string,
		options?: { again?: boolean },
	): Promise<void>;
	/** Takes the bind down. */
	release(): Promise<void>;
}

export function createMemoryNasBind(
	helper: Pick<HelperClient, "call">,
	path: string = MEMORY_NAS_PATH,
): MemoryNasBind {
	/** `<share> <box>` this process bound last; null when not, or not sure. */
	let bound: string | null = null;
	/** One call at a time. */
	let tail: Promise<unknown> = Promise.resolve();
	const queued = <T>(task: () => Promise<T>): Promise<T> => {
		const run = tail.then(task);
		tail = run.catch(() => {});
		return run;
	};
	return {
		path,
		ensure: (share, box, options) =>
			queued(async () => {
				const wanted = `${share} ${box}`;
				if (bound === wanted && !options?.again) return;
				bound = null;
				await helper.call("memory.bind.start", { share, box });
				bound = wanted;
			}),
		release: () =>
			queued(async () => {
				bound = null;
				await helper.call("memory.bind.stop", {});
			}),
	};
}
