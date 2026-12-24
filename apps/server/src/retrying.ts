// A step that needs Docker and is made by neod itself: when it failed because Docker did not answer, it is made again after a
// pause that grows, until it works once. Nobody else would start it again before the next start of neod or its next timer.

export interface Retrying {
	/**
	 * Makes the step after the next pause; nothing while one is already to come, or after `stop`. `told`: the failure that
	 * began this, which the caller has told of.
	 */
	schedule(told?: unknown): void;
	stop(): void;
}

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export function retrying(
	step: () => Promise<unknown>,
	first = 60_000,
	most = 3_600_000,
	/** Told when a try fails with another message than the one before: a lasting reason does not stay unsaid. */
	onError?: (error: unknown) => void,
): Retrying {
	let pause = first;
	let said: string | undefined;
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	const run = async () => {
		try {
			await step();
			pause = first;
			said = undefined;
			timer = undefined;
		} catch (error) {
			// the next try comes later
			if (messageOf(error) !== said) onError?.(error);
			said = messageOf(error);
			pause = Math.min(pause * 2, most);
			timer = undefined;
			schedule();
		}
	};
	const schedule = (told?: unknown) => {
		if (told !== undefined) said = messageOf(told);
		if (stopped || timer) return;
		timer = setTimeout(() => void run(), pause);
		timer.unref?.();
	};
	return {
		schedule,
		stop: () => {
			stopped = true;
			clearTimeout(timer);
		},
	};
}
