import { runChildMain } from "./disk-scan.js";

/**
 * The child of `disk.scan`, started by the helper under `nice -n 19` and `ionice -c 3`: reads one JSON request on stdin,
 * walks, prints one JSON answer on stdout and exits. SIGTERM (the helper's stop) ends the walk early and the answer is the
 * tree seen so far with `complete: false`. It reads no file but what the walk lists, and writes nothing.
 *
 * While it walks it prints a progress line now and then (`P ` and the JSON, a line end); the helper reads those apart from
 * the answer, which is the last thing on stdout.
 */

const MAX_INPUT_BYTES = 1024 * 1024;

const stopper = new AbortController();
process.on("SIGTERM", () => stopper.abort());
process.on("SIGINT", () => stopper.abort());

async function main(): Promise<void> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_INPUT_BYTES) throw new Error("request too large");
		chunks.push(chunk);
	}
	const out = await runChildMain(
		Buffer.concat(chunks).toString("utf8"),
		stopper.signal,
		(progress) => process.stdout.write(`P ${JSON.stringify(progress)}\n`),
	);
	process.stdout.write(out, () => process.exit(0));
}

main().catch(() => process.exit(2));
