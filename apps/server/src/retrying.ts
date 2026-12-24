// A step that needs Docker and is made by neod itself: when it failed because Docker did not answer, it is made again after a
// pause that grows, until it works once. Nobody else would start it again before the next start of neod or its next timer.

export interface Retrying {
	/** Makes the step after the next pause; nothing while one is already to come, or after `stop`. */
	schedule(): void;
	stop(): void;
}

export function retrying(
	step: () => Promise<unknown>,
	first = 60_000,
	most = 3_600_000,
): Retrying {
	let pause = first;
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	const run = async () => {
		try {
			await step();
			pause = first;
			timer = undefined;
		} catch {
			// the caller told of the failure that began this; the next try comes later
			pause = Math.min(pause * 2, most);
			timer = undefined;
			schedule();
		}
	};
	const schedule = () => {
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
