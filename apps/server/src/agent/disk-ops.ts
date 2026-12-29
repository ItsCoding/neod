import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { LineReader } from "@neo/host/box/lines";
import {
	BOX_DISK_LIMITS,
	BOX_DISK_STOP,
	type BoxDiskScanArgs,
	type BoxDiskScanOut,
	DISK_SCAN_LOCAL_MAX_MS,
	DiskScanProgress,
	HELPER_MAX_PROGRESS_BYTES,
	NeoError,
} from "@neo/shared";
import type { AgentHelper } from "./ops.js";
import type { StreamIo, StreamStart } from "./session.js";

// The box's side of the Disk app's scan (`@neo/shared/box-disk` has the protocol). The first server names a root and nothing else:
// how long the walk may take and that it never enters a network share is said here, and the root helper of this box checks the root
// against its own mount table. The walk ends with the session: nothing goes on here that nobody sees.

const gzipAsync = promisify(gzip);

export function createDiskHandlers(helper: AgentHelper | undefined) {
	return {
		"disk.scan": async ({ root }: BoxDiskScanArgs): Promise<StreamStart> => {
			if (!helper)
				throw new NeoError("UNAVAILABLE", "neo-helper is not available");
			return { result: null, run: (io) => scan(helper, root, io) };
		},
	};
}

async function scan(
	helper: AgentHelper,
	root: string,
	io: StreamIo,
): Promise<void> {
	const stop = new AbortController();
	/** Nobody is there for the answer any more. */
	let gone = false;
	const leave = (): void => {
		gone = true;
		stop.abort();
	};
	if (io.signal.aborted) leave();
	else io.signal.addEventListener("abort", leave, { once: true });

	const send = (out: BoxDiskScanOut): void => {
		if (!gone) io.output.write(`${JSON.stringify(out)}\n`);
	};

	// `stop` is the only thing the first server says: the end of the input, or anything else, is a session that broke
	const reader = new LineReader(io.input, BOX_DISK_STOP.length);
	void (async () => {
		while (!gone) {
			const line = await reader.readLine().catch(() => null);
			if (line === BOX_DISK_STOP) stop.abort();
			else leave();
		}
	})();

	try {
		const result = await helper.call(
			"disk.scan",
			{ root, maxMs: DISK_SCAN_LOCAL_MAX_MS, allowedNas: [] },
			{
				signal: stop.signal,
				onProgress: (value) => {
					const parsed = DiskScanProgress.safeParse(value);
					// what the first server does not read yet is not piled up here
					if (!parsed.success || io.output.writableNeedDrain) return;
					const out = { progress: parsed.data };
					if (
						Buffer.byteLength(JSON.stringify(out)) <= HELPER_MAX_PROGRESS_BYTES
					)
						send(out);
				},
			},
		);
		const data = await gzipAsync(Buffer.from(JSON.stringify(result)));
		if (data.length > BOX_DISK_LIMITS.gzipBytes)
			throw new NeoError("UNAVAILABLE", "The result of the scan is too large");
		send({ done: { bytes: data.length } });
		if (!gone) io.output.write(data);
	} catch (error) {
		send({
			failed:
				error instanceof NeoError
					? { code: error.code, message: error.message.slice(0, 500) }
					: { code: "INTERNAL", message: "The scan failed" },
		});
	} finally {
		io.signal.removeEventListener("abort", leave);
	}
}
