// While a running machine's disks are read in place, what it writes goes into layers in the VM pool, and merging them back writes
// it once more into the disks. This looks at the room every few seconds and says when it is time to stop: while the free room is
// still enough to merge what is there.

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

export function watchOverlay(opts: OverlayWatchOptions): { stop(): void } {
	let stopped = false;
	let looking = false;
	let told = false;
	const look = async () => {
		if (stopped || looking) return;
		looking = true;
		try {
			const [free, overlay] = await Promise.all([
				opts.freeBytes(),
				opts.overlayBytes(),
			]);
			if (!stopped && free < opts.floorBytes + overlay) {
				stop();
				opts.onLow({ free, overlay });
			}
		} catch (error) {
			// unknown is not "too full": nothing is stopped on a probe that failed
			if (!told && !stopped) {
				told = true;
				opts.log(
					`the room in the VM pool could not be looked at: ${error instanceof Error ? error.message : "?"}`,
				);
			}
		} finally {
			looking = false;
		}
	};
	const timer = setInterval(() => void look(), opts.everyMs);
	const stop = () => {
		stopped = true;
		clearInterval(timer);
	};
	return { stop };
}
