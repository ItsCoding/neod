import { z } from "zod";
import { AgentError, type AgentOpTable } from "./agent-wire.js";
import { DISK_SCAN_LOCAL_MAX_MS, DiskScanProgress } from "./disk.js";
import { NormalisedAbsolutePath } from "./terminal.js";

// The scan of a file system of a second box (`disk.scan` of the agent). The root helper of the box does the walk, as on this
// server. It is a byte stream and no `helper.call`: a walk takes up to 30 minutes and its answer up to 8 MiB, and a stop is to
// give the tree so far. After the first line (`null`: the box is ready) the box sends lines (`BoxDiskScanOut`): progress, and at
// the end `done` with a number of bytes and exactly those bytes, the gzip of a `DiskScanResult` as JSON, or `failed`. The first
// server sends one line at most, `BOX_DISK_STOP`; the box then sends what it has.

const MIB = 2 ** 20;

/** What the first server takes of a box: one that was taken over must not fill or stop it. */
export const BOX_DISK_LIMITS = {
	/** The packed result. */
	gzipBytes: 8 * MIB,
	/** The result unpacked: the helper's own limit is 8 MiB. */
	jsonBytes: 9 * MIB,
	/** One line of the box. A failure's sentence is the longest there is. */
	lineBytes: 4096,
	/** Progress is passed on at most this often: ten times a second. The helper reports four times a second at most. */
	progressIntervalMs: 100,
	/** Lines of progress in one scan. */
	progressLines: 20_000,
	/** No line (and no bytes) for this long: the scan failed. */
	silenceMs: 5 * 60_000,
	/** The whole scan: the box's own time limit, and the time to pack and send the result. */
	maxMs: DISK_SCAN_LOCAL_MAX_MS + 10 * 60_000,
} as const;

/** The one line the first server may send while a scan runs. */
export const BOX_DISK_STOP = "stop";

/** Only a root: the time limit and "no network share" are the box's own. */
export const BoxDiskScanArgs = z.strictObject({ root: NormalisedAbsolutePath });
export type BoxDiskScanArgs = z.infer<typeof BoxDiskScanArgs>;

export const BoxDiskScanOut = z.union([
	z.strictObject({ progress: DiskScanProgress }),
	z.strictObject({
		done: z.strictObject({
			bytes: z.number().int().min(1).max(BOX_DISK_LIMITS.gzipBytes),
		}),
	}),
	z.strictObject({ failed: AgentError }),
]);
export type BoxDiskScanOut = z.infer<typeof BoxDiskScanOut>;

/** Not core: a box on another release refuses it with the usual sentence. */
export const BOX_DISK_OPS = {
	"disk.scan": { args: BoxDiskScanArgs, result: z.null(), mode: "stream" },
} as const satisfies AgentOpTable;
