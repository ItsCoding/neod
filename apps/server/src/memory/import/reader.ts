import { Worker } from "node:worker_threads";
import { type ReadEvent, type ReadRequest, readExport } from "./read.js";

// How neod reads an export: in a thread with a heap of its own. What one chat may hold is bounded before it is parsed
// (`read.ts`), which keeps the peak far below this heap; the heap is the second net, and a thread that reaches it ends the
// reading of that file and nothing else. It is no process of its own: its memory counts as neod's. From the sources (tests,
// no built files) it runs in the process.

/** `signal`: ends the reading at once, also in the middle of a file. */
export type ExportReader = (
	request: ReadRequest,
	signal?: AbortSignal,
) => AsyncGenerator<ReadEvent>;

/** The most a reading thread may hold: with what neod needs beside it, under 700 MB more than neod's own. */
const HEAP_MB = 512;

export function threadReader(
	file = new URL("./worker.js", import.meta.url),
	heapMb = HEAP_MB,
): ExportReader {
	return async function* (request, signal) {
		if (signal?.aborted) return;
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
		const abort = () => {
			end(new Error("aborted"));
			// nobody waits for it: a thread in the middle of a chat ends when it can
			worker.unref();
			void worker.terminate();
		};
		signal?.addEventListener("abort", abort, { once: true });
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
			signal?.removeEventListener("abort", abort);
			if (!signal?.aborted) await worker.terminate();
		}
	};
}

export const defaultReader = (): ExportReader =>
	import.meta.url.endsWith(".ts") ? readExport : threadReader();
