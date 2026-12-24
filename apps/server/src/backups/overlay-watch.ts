// While a running machine's disks are read in place, what it writes goes into layers in the VM pool, and merging them back writes
// it once more into the disks. This looks at the room every few seconds (more often when it gets short) and says when it is time to
// stop: while the free room is still enough to merge what is there.

export interface OverlayWatchOptions {
	/** Free bytes of the file system that holds the VM pool. */
	freeBytes: () => Promise<number>;
	/** What the layers take now. */
	overlayBytes: () => Promise<number>;
	/** Room that has to stay free on top of what the merge needs. */
	floorBytes: number;
	everyMs: number;
	/** Called once, when `free < floorBytes + overlay`. */
	onLow: (state: { free: number; overlay: number }) => void;
	log: (line: string) => void;
}

/** How often it looks once the room is getting short: below four times what stops the backup. */
const CLOSE_MS = 3_000;

/** When to look at the room next (also for the unit that holds a layer on a second box, `jobs/kinds/vm-layer.ts`). */
export const nextLookMs = (
	free: number,
	needed: number,
	everyMs: number,
): number => (free < 4 * needed ? Math.min(CLOSE_MS, everyMs) : everyMs);

export function watchOverlay(opts: OverlayWatchOptions): { stop(): void } {
	let stopped = false;
	let told = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let everyMs = opts.everyMs;
	const stop = () => {
		stopped = true;
		clearTimeout(timer);
	};
	const failed = (error: unknown) => {
		if (told || stopped) return;
		told = true;
		opts.log(
			`the room in the VM pool could not be looked at: ${error instanceof Error ? error.message : "?"}`,
		);
	};
	/** The last size the layers were read with, and the free room then. */
	let known: { overlay: number; free: number } | null = null;
	const look = async () => {
		try {
			const [free, read] = await Promise.all([
				opts.freeBytes(),
				opts.overlayBytes().catch((error: unknown) => {
					failed(error);
					return null;
				}),
			]);
			if (stopped) return;
			if (read !== null) known = { overlay: read, free };
			else known ??= { overlay: 0, free };
			// a size that cannot be read is assumed the worst: every byte that went since the last reading is in the layers
			const overlay = read ?? known.overlay + Math.max(0, known.free - free);
			const needed = opts.floorBytes + overlay;
			if (free < needed) {
				stop();
				opts.onLow({ free, overlay });
				return;
			}
			everyMs = nextLookMs(free, needed, opts.everyMs);
		} catch (error) {
			// a free room that cannot be read is not "too full": nothing is stopped on it
			failed(error);
		}
		next();
	};
	// one look after the other: the next one is planned when this one has its answer
	const next = () => {
		if (!stopped) timer = setTimeout(() => void look(), everyMs);
	};
	next();
	return { stop };
}
