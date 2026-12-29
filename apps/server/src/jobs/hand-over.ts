import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import type { JobService } from "./service.js";
import { isFinal } from "./store.js";

// How a job gets a secret. A job's parameters are kept in the database and in its folder, so a secret is in none of them: the server puts
// it into a 0600 file of the job's folder once the job has started, and the job reads that file once and deletes it. It is in no
// parameter, no argument list, no environment and no log.

/** Reads what the server left in the job's folder as `file`, and removes the file at once. Waits a little for it. */
export async function takeHandedOver(
	dir: string,
	file: string,
	/** What it is, for the error of a job that waited in vain. */
	what: string,
	waitMs = 60_000,
	/** Ends the wait when the job is cancelled. */
	signal?: AbortSignal,
): Promise<string> {
	if (dir === "")
		throw new NeoError("INTERNAL", `The job has no folder for ${what}`);
	const path = join(dir, file);
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const text = await readFile(path, "utf8");
			await unlink(path).catch(() => {});
			return text;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (signal?.aborted)
				throw new NeoError("CONFLICT", "The job was cancelled");
			if (Date.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					`${what.charAt(0).toUpperCase()}${what.slice(1)} never arrived`,
				);
			await new Promise((r) => setTimeout(r, 100));
		}
	}
}

/**
 * Gives a started job `content` as `file` and removes the file when the job is over, even if the job never read it. What cannot be handed
 * over cancels the job: it would only wait for it.
 */
export async function handOver(
	jobs: Pick<JobService, "dirOf" | "watch" | "cancel">,
	jobId: string,
	file: string,
	content: () => string | Promise<string>,
): Promise<void> {
	const path = join(jobs.dirOf(jobId), file);
	// under another name until it is whole: the job takes the file as soon as it is there
	const making = `${path}.new`;
	const drop = () =>
		Promise.all([path, making].map((p) => unlink(p).catch(() => {})));
	try {
		await writeFile(making, await content(), { mode: 0o600 });
		await chmod(making, 0o600);
		await rename(making, path);
	} catch (error) {
		await jobs.cancel(jobId).catch(() => {});
		await drop();
		throw error;
	}
	let unwatch: (() => void) | undefined;
	unwatch = jobs.watch(jobId, (view) => {
		if (!isFinal(view.state)) return;
		void drop();
		queueMicrotask(() => unwatch?.());
	});
}
