const EXPIRES_MS = 2 * 60_000;

/**
 * The sudo password of one VM upgrade run, in this process's memory and nowhere else. The router puts it under the id of
 * the job it starts; the job takes it once, writes it to ssh's standard input and overwrites the buffer. An entry nobody
 * took is overwritten and dropped after two minutes. It is never a job parameter, an environment variable or an argument.
 */
export interface SudoPasswords {
	/** Keeps the password under `jobId`. */
	put(jobId: string, password: string): void;
	/** Gives the password away and forgets it; the caller overwrites the buffer when it is done. Null when there is none. */
	take(jobId: string): Buffer | null;
	/** Overwrites and drops everything (shutdown). */
	clear(): void;
	/** How many passwords are held (for tests of the cleanup). */
	size(): number;
}

export function createSudoPasswords(
	options: { expiresMs?: number } = {},
): SudoPasswords {
	const entries = new Map<
		string,
		{ buffer: Buffer; timer: ReturnType<typeof setTimeout> }
	>();
	const drop = (jobId: string): Buffer | null => {
		const entry = entries.get(jobId);
		if (!entry) return null;
		clearTimeout(entry.timer);
		entries.delete(jobId);
		return entry.buffer;
	};
	return {
		put(jobId, password) {
			drop(jobId)?.fill(0);
			const timer = setTimeout(
				() => drop(jobId)?.fill(0),
				options.expiresMs ?? EXPIRES_MS,
			);
			timer.unref?.();
			entries.set(jobId, { buffer: Buffer.from(password, "utf8"), timer });
		},
		take: drop,
		clear() {
			for (const jobId of [...entries.keys()]) drop(jobId)?.fill(0);
		},
		size: () => entries.size,
	};
}
