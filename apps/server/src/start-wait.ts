// A step of the start that asks Docker. neod has to come up while Docker hangs (that is when the owner needs the panel), and
// Fastify ends the whole start when one `onReady` hook takes 10 s: such a step is waited for a moment, then it goes on by itself.

/** Short enough that every such step of one start can run into it. */
export const START_WAIT_MS = 2000;

/**
 * Runs `step` and waits for it for `ms` at most. One that ends in time behaves as if it were simply awaited. One that takes
 * longer is left running; what it throws then is told to `onError`.
 */
export async function waitAMoment(
	step: () => Promise<unknown>,
	onError: (error: unknown) => void,
	ms = START_WAIT_MS,
): Promise<void> {
	const work = step();
	let timer: NodeJS.Timeout | undefined;
	let left = false;
	try {
		await Promise.race([
			work,
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					left = true;
					resolve();
				}, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	if (left) void work.catch(onError);
}
