import { readFile } from "node:fs/promises";

// What the NFS client of this host did on each neo share since the last look: the kernel's own counters
// (/proc/self/mountstats), so it sees every process that uses the share (neo, containers, restic, a library scan),
// not only neo's code. Used to find what wakes the NAS disks: a line with reads, writes or directory listings in
// it is access that has to hit the NAS disk, a metadata-only line (getattr, access, statfs) usually is answered
// from the NAS's memory.

export interface NfsStats {
	device: string;
	/** RPC calls per operation since the mount (READ, WRITE, READDIR, GETATTR, ...). */
	ops: Record<string, number>;
	/** Bytes the server sent and received for file data (not the page cache hits). */
	readBytes: number;
	writeBytes: number;
}

/** Operations a NAS normally answers from memory; a window with only these is logged at debug level. */
const METADATA_OPS = new Set([
	"NULL",
	"GETATTR",
	"ACCESS",
	"LOOKUP",
	"LOOKUP_ROOT",
	"FSSTAT",
	"FSINFO",
	"PATHCONF",
	"STATFS",
	"SERVER_CAPS",
]);

/** The NFS mounts under `root`, from the text of /proc/self/mountstats. */
export function parseMountstats(
	text: string,
	root: string,
): Map<string, NfsStats> {
	const out = new Map<string, NfsStats>();
	for (const block of text.split(/^(?=device )/m)) {
		const head = /^device (\S+) mounted on (\S+) with fstype (\S+)/.exec(block);
		if (!head?.[3]?.startsWith("nfs")) continue;
		const [, device = "", mountPoint = ""] = head;
		if (mountPoint !== root && !mountPoint.startsWith(`${root}/`)) continue;
		const stats: NfsStats = { device, ops: {}, readBytes: 0, writeBytes: 0 };
		const bytes = /^\s*bytes:\s+(.+)$/m.exec(block)?.[1]?.trim().split(/\s+/);
		// normalread normalwrite directread directwrite servread servwrite readpages writepages
		stats.readBytes = Number(bytes?.[4] ?? 0);
		stats.writeBytes = Number(bytes?.[5] ?? 0);
		const perOp = block.split("per-op statistics")[1] ?? "";
		for (const line of perOp.split("\n")) {
			const op = /^\s*([A-Z][A-Z0-9_]*):\s+(\d+)/.exec(line);
			if (op?.[1] && Number(op[2]) > 0) stats.ops[op[1]] = Number(op[2]);
		}
		out.set(mountPoint, stats);
	}
	return out;
}

export interface NfsWindow {
	ops: Record<string, number>;
	readBytes: number;
	writeBytes: number;
	/** true when something beyond metadata happened: that is what touches the NAS disks */
	data: boolean;
}

/** What changed between two looks at one mount; null when nothing did or the counters restarted (remount). */
export function diffStats(before: NfsStats, now: NfsStats): NfsWindow | null {
	const ops: Record<string, number> = {};
	for (const [op, count] of Object.entries(now.ops)) {
		const delta = count - (before.ops[op] ?? 0);
		if (delta < 0) return null;
		if (delta > 0) ops[op] = delta;
	}
	const readBytes = now.readBytes - before.readBytes;
	const writeBytes = now.writeBytes - before.writeBytes;
	if (readBytes < 0 || writeBytes < 0) return null;
	if (Object.keys(ops).length === 0) return null;
	return {
		ops,
		readBytes,
		writeBytes,
		data: Object.keys(ops).some((op) => !METADATA_OPS.has(op)),
	};
}

/** What the NFS client did on one mount between two looks, by the classes the process overview names. */
export interface ShareDelta {
	readBytes: number;
	writeBytes: number;
	/** Everything that is neither a listing nor a check: reads, writes, commits and what belongs to them. */
	dataOps: number;
	listOps: number;
	checkOps: number;
}

const LIST_OPS = new Set(["READDIR", "READDIRPLUS"]);

/** All zero for a first look, an idle mount and counters that began again (remount). */
export function shareDelta(
	before: NfsStats | undefined,
	now: NfsStats,
): ShareDelta {
	const window = before ? diffStats(before, now) : null;
	const delta: ShareDelta = {
		readBytes: window?.readBytes ?? 0,
		writeBytes: window?.writeBytes ?? 0,
		dataOps: 0,
		listOps: 0,
		checkOps: 0,
	};
	for (const [op, count] of Object.entries(window?.ops ?? {})) {
		if (METADATA_OPS.has(op)) delta.checkOps += count;
		else if (LIST_OPS.has(op)) delta.listOps += count;
		else delta.dataOps += count;
	}
	return delta;
}

export interface ActivityLog {
	info(o: object, m: string): void;
	debug(o: object, m: string): void;
}

export interface NfsActivityOptions {
	root: string;
	log: ActivityLog;
	clock: () => number;
	/** The text of /proc/self/mountstats (tests pass their own). */
	read?: () => Promise<string>;
}

export class NfsActivity {
	#before = new Map<string, NfsStats>();
	#at = 0;
	#off = false;
	readonly #o: NfsActivityOptions;

	constructor(options: NfsActivityOptions) {
		this.#o = options;
	}

	/** Logs what each share did since the previous call. The first call only takes the baseline. */
	async sample(): Promise<void> {
		if (this.#off) return;
		let text: string;
		try {
			text = await (
				this.#o.read ?? (() => readFile("/proc/self/mountstats", "utf8"))
			)();
		} catch {
			// no /proc/self/mountstats (not Linux, or hidden): nothing to watch, and no error every minute
			this.#off = true;
			this.#o.log.debug(
				{},
				"nfs activity logging is off: mountstats cannot be read",
			);
			return;
		}
		const now = parseMountstats(text, this.#o.root);
		const at = this.#o.clock();
		for (const [share, stats] of now) {
			const before = this.#before.get(share);
			const window = before ? diffStats(before, stats) : null;
			if (!window) continue;
			const line = {
				share,
				device: stats.device,
				ops: window.ops,
				readBytes: window.readBytes,
				writeBytes: window.writeBytes,
				windowMs: at - this.#at,
			};
			if (window.data) this.#o.log.info(line, `nfs activity on ${share}`);
			else this.#o.log.debug(line, `nfs metadata only on ${share}`);
		}
		this.#before = now;
		this.#at = at;
	}
}
