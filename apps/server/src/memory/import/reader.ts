import { Worker } from "node:worker_threads";
import { type ReadEvent, type ReadRequest, readExport } from "./read.js";

// How neod reads an export: in a thread with a heap of its own, so that a file made to use all memory ends the thread and not
// neod. From the sources (tests, no built files) it runs in the process.

export type ExportReader = (request: ReadRequest) => AsyncGenerator<ReadEvent>;

/** The most a reading thread may hold; one chat of the largest size fits. */
const HEAP_MB = 768;

export function threadReader(
	file = new URL("./worker.js", import.meta.url),
	heapMb = HEAP_MB,
): ExportReader {
	return async function* (request) {
		const worker = new Worker(file, {
			workerData: request,
			resourceLimits: { maxOldGenerationSizeMb: heapMb },
			// it needs nothing of neod's environment or flags
			env: {},
			execArgv: [],
		});
		let waiting: ((event: ReadEvent | null | Error) => void) | undefined;
		let ended: Error | undefined;
		const end = (error: Error) => {
			ended ??= error;
			waiting?.(ended);
		};
		worker.on("message", (event: ReadEvent | null) => waiting?.(event));
		// the codes only: a message could hold words of the file
		worker.on("error", (error: Error) =>
			end(new Error((error as NodeJS.ErrnoException).code ?? error.name)),
		);
		worker.on("exit", () => end(new Error("exit")));
		try {
			for (;;) {
				const event = await new Promise<ReadEvent | null | Error>((resolve) => {
					if (ended) return resolve(ended);
					waiting = resolve;
					worker.postMessage("next");
				});
				if (event instanceof Error) throw event;
				if (event === null) return;
				yield event;
			}
		} finally {
			waiting = undefined;
			await worker.terminate();
		}
	};
}

export const defaultReader = (): ExportReader =>
	import.meta.url.endsWith(".ts") ? readExport : threadReader();
