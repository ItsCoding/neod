import { parentPort, workerData } from "node:worker_threads";
import { type ReadRequest, readExport } from "./read.js";

// The thread that reads an export: one event for each "next" of neod, so that it never runs ahead of what is stored. What goes
// wrong here ends this thread and nothing else; no error of it is logged, a file's words could be in it.

const events = readExport(workerData as ReadRequest);
parentPort?.on("message", () => {
	events.next().then(
		({ value }) => parentPort?.postMessage(value ?? null),
		() => process.exit(1),
	);
});
