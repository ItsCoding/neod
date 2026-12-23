/**
 * Runs `fn` over `items` with at most `limit` calls at a time and answers in the order of `items`. A failure of one item is that
 * item's own: every item is run, the answers say which ones failed.
 */
export async function settledLimited<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const out: PromiseSettledResult<R>[] = new Array(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (;;) {
			const i = next++;
			if (i >= items.length) return;
			try {
				out[i] = {
					status: "fulfilled",
					value: await fn(items[i] as T, i),
				};
			} catch (reason) {
				out[i] = { status: "rejected", reason };
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
	);
	return out;
}
