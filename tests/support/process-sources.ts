// Parsers and one builder for the real-host proofs of the process overview (tests/integration-real/process-sources.test.ts).
// They read the kernel's own text formats: /proc/<pid>/io, /proc/<pid>/fdinfo/<n>, /proc/<pid>/mountinfo,
// /proc/self/mountstats, and the output of `ss -tinHOe`. Pure, so that process-sources.test.ts (unit) can pin them on
// the examples of the kernel documentation and the format strings of the kernel and iproute2 sources.

export interface ProcIo {
	rchar: number;
	wchar: number;
	syscr: number;
	syscw: number;
	readBytes: number;
	writeBytes: number;
	cancelledWriteBytes: number;
}

/** The seven counters of /proc/<pid>/io (Documentation/filesystems/proc.rst, section 3.3); null when one is missing. */
export function parseProcIo(text: string): ProcIo | null {
	const fields = new Map<string, number>();
	for (const line of text.split("\n")) {
		const m = /^([a-z_]+):\s+(\d+)\s*$/.exec(line);
		if (m?.[1] !== undefined && m[2] !== undefined)
			fields.set(m[1], Number(m[2]));
	}
	const get = (key: string): number | undefined => fields.get(key);
	const [rchar, wchar, syscr, syscw, readBytes, writeBytes, cancelled] = [
		"rchar",
		"wchar",
		"syscr",
		"syscw",
		"read_bytes",
		"write_bytes",
		"cancelled_write_bytes",
	].map(get);
	if (
		rchar === undefined ||
		wchar === undefined ||
		syscr === undefined ||
		syscw === undefined ||
		readBytes === undefined ||
		writeBytes === undefined ||
		cancelled === undefined
	)
		return null;
	return {
		rchar,
		wchar,
		syscr,
		syscw,
		readBytes,
		writeBytes,
		cancelledWriteBytes: cancelled,
	};
}

export interface Fdinfo {
	pos: number;
	/** `flags` is printed in octal. */
	flags: number;
	mntId: number;
	ino: number;
}

/** /proc/<pid>/fdinfo/<n>: pos, flags (octal), mnt_id, ino; null when one of the four is missing. */
export function parseFdinfo(text: string): Fdinfo | null {
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		const m = /^([a-z_]+):\s*(\S+)\s*$/.exec(line);
		if (m?.[1] !== undefined && m[2] !== undefined && !fields.has(m[1]))
			fields.set(m[1], m[2]);
	}
	const pos = fields.get("pos");
	const flags = fields.get("flags");
	const mntId = fields.get("mnt_id");
	const ino = fields.get("ino");
	if (
		pos === undefined ||
		flags === undefined ||
		mntId === undefined ||
		ino === undefined
	)
		return null;
	return {
		pos: Number(pos),
		flags: Number.parseInt(flags, 8),
		mntId: Number(mntId),
		ino: Number(ino),
	};
}

export interface MountinfoEntry {
	id: number;
	parent: number;
	/** `major:minor` of the file system's st_dev. */
	dev: string;
	root: string;
	mountPoint: string;
	options: string;
	optional: string[];
	fstype: string;
	source: string;
	superOptions: string;
}

/** The kernel escapes space, tab, newline and backslash in paths as \040 \011 \012 \134. */
const unescapeMountPath = (s: string): string =>
	s.replace(/\\([0-7]{3})/g, (_, oct: string) =>
		String.fromCharCode(Number.parseInt(oct, 8)),
	);

/** /proc/<pid>/mountinfo (proc.rst section 3.5): one entry per line; a line that does not parse is skipped. */
export function parseMountinfo(text: string): MountinfoEntry[] {
	const out: MountinfoEntry[] = [];
	for (const line of text.split("\n")) {
		const t = line.split(" ");
		const sep = t.indexOf("-", 6);
		if (t.length < 10 || sep < 6) continue;
		const [id, parent, dev, root, mountPoint, options] = t;
		const [fstype, source, superOptions] = t.slice(sep + 1);
		if (
			id === undefined ||
			parent === undefined ||
			dev === undefined ||
			root === undefined ||
			mountPoint === undefined ||
			options === undefined ||
			fstype === undefined
		)
			continue;
		out.push({
			id: Number(id),
			parent: Number(parent),
			dev,
			root: unescapeMountPath(root),
			mountPoint: unescapeMountPath(mountPoint),
			options,
			optional: t.slice(6, sep),
			fstype,
			source: source ?? "",
			superOptions: superOptions ?? "",
		});
	}
	return out;
}

export interface NfsOpStats {
	ops: number;
	ntrans: number;
	timeouts: number;
	bytesSent: number;
	bytesRecv: number;
	queueMs: number;
	rttMs: number;
	executeMs: number;
}

/** The `bytes:` line of nfs_show_stats (fs/nfs/super.c), in the order of enum nfs_stat_bytecounters. */
export interface NfsBytes {
	normalRead: number;
	normalWrite: number;
	directRead: number;
	directWrite: number;
	serverRead: number;
	serverWrite: number;
	readPages: number;
	writePages: number;
}

export interface MountstatsEntry {
	device: string;
	mountPoint: string;
	fstype: string;
	bytes: NfsBytes | null;
	/** Per-op rows of rpc_clnt_show_stats (net/sunrpc/stats.c), also the ones that are 0. */
	ops: Record<string, NfsOpStats>;
}

/** /proc/self/mountstats: the file systems that print statistics (NFS); other `device` blocks come back with no `bytes` or ops. */
export function parseMountstats(text: string): MountstatsEntry[] {
	const out: MountstatsEntry[] = [];
	for (const block of text.split(/^(?=device )/m)) {
		const head = /^device (\S+) mounted on (\S+) with fstype (\S+)/.exec(block);
		if (!head?.[1] || !head[2] || !head[3]) continue;
		const bytesLine = /^\s*bytes:\s+(.+)$/m.exec(block)?.[1];
		const n = bytesLine?.trim().split(/\s+/).map(Number) ?? [];
		const bytes: NfsBytes | null =
			n.length >= 8
				? {
						normalRead: n[0] ?? 0,
						normalWrite: n[1] ?? 0,
						directRead: n[2] ?? 0,
						directWrite: n[3] ?? 0,
						serverRead: n[4] ?? 0,
						serverWrite: n[5] ?? 0,
						readPages: n[6] ?? 0,
						writePages: n[7] ?? 0,
					}
				: null;
		const ops: Record<string, NfsOpStats> = {};
		const perOp = block.split("per-op statistics")[1] ?? "";
		for (const line of perOp.split("\n")) {
			const m =
				/^\s*([A-Za-z][A-Za-z0-9_]*):\s+(\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+)/.exec(
					line,
				);
			if (!m?.[1]) continue;
			const v = m.slice(2, 10).map(Number);
			ops[m[1]] = {
				ops: v[0] ?? 0,
				ntrans: v[1] ?? 0,
				timeouts: v[2] ?? 0,
				bytesSent: v[3] ?? 0,
				bytesRecv: v[4] ?? 0,
				queueMs: v[5] ?? 0,
				rttMs: v[6] ?? 0,
				executeMs: v[7] ?? 0,
			};
		}
		out.push({
			device: head[1],
			mountPoint: head[2],
			fstype: head[3],
			bytes,
			ops,
		});
	}
	return out;
}

/** The request counts per operation that are above 0. */
export const opCounts = (e: MountstatsEntry): Record<string, number> =>
	Object.fromEntries(
		Object.entries(e.ops)
			.filter(([, s]) => s.ops > 0)
			.map(([op, s]) => [op, s.ops]),
	);

/** The operations whose count went up between two looks, with by how much. */
export function opsRaised(
	before: MountstatsEntry,
	after: MountstatsEntry,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [op, s] of Object.entries(after.ops)) {
		const d = s.ops - (before.ops[op]?.ops ?? 0);
		if (d !== 0) out[op] = d;
	}
	return out;
}

/** The bytes a given operation sent (WRITE) or received (READ) between two looks. */
export const opBytesDelta = (
	before: MountstatsEntry,
	after: MountstatsEntry,
	op: string,
	dir: "sent" | "recv",
): number => {
	const a = after.ops[op];
	const b = before.ops[op];
	const key = dir === "sent" ? "bytesSent" : "bytesRecv";
	return (a?.[key] ?? 0) - (b?.[key] ?? 0);
};

export interface SsSocket {
	state: string;
	local: string;
	peer: string;
	localPort: number;
	peerPort: number;
	ino: number | null;
	uid: number | null;
	bytesSent: number | null;
	bytesAcked: number | null;
	bytesReceived: number | null;
}

const portOf = (addr: string): number =>
	Number(addr.slice(addr.lastIndexOf(":") + 1));

/**
 * `ss -tinHOe`: one line per TCP socket (-O), no header (-H), numeric (-n), with tcp_info (-i) and the extended line (-e,
 * which prints `uid:` and `ino:`). The first five columns are state, Recv-Q, Send-Q, local and peer address; the rest is
 * `key:value` words, of which the ones read here are `uid:` (ss.c prints it only when the owner is not root), `ino:`
 * (always printed by ss.c) and `bytes_sent:`, `bytes_acked:`, `bytes_received:` (printed only when not 0). A value that
 * is not printed is null.
 */
export function parseSs(text: string): SsSocket[] {
	const out: SsSocket[] = [];
	for (const line of text.split("\n")) {
		const t = line.trim().split(/\s+/);
		if (t.length < 5 || t[3] === undefined || t[4] === undefined) continue;
		const word = (key: string): number | null => {
			const m = new RegExp(`(?:^|\\s)${key}:(\\d+)(?:\\s|$)`).exec(line);
			return m?.[1] !== undefined ? Number(m[1]) : null;
		};
		out.push({
			state: t[0] ?? "",
			local: t[3],
			peer: t[4],
			localPort: portOf(t[3]),
			peerPort: portOf(t[4]),
			ino: word("ino"),
			uid: word("uid"),
			bytesSent: word("bytes_sent"),
			bytesAcked: word("bytes_acked"),
			bytesReceived: word("bytes_received"),
		});
	}
	return out;
}

/**
 * The text of a one-shot unit that has the sandbox of `unitText` (the [Service] sections of a unit file of install/units, or
 * of `systemctl cat` of it) and runs `execStart` once, with its output in two files. Everything that makes the sandbox is kept
 * as it is (also the repeated SystemCallFilter lines, which a `systemd-run -p` per property would not keep); the [Unit]
 * section, the socket dependency, the commands and the restart policy are replaced. `RuntimeDirectory` goes too: systemd
 * removes that folder when the unit stops, which would take it from the running service.
 */
export function sandboxUnit(
	unitText: string,
	opts: { execStart: string; stdout: string; stderr: string },
): string {
	const drop = new Set([
		"ExecStart",
		"ExecStartPre",
		"ExecStartPost",
		"ExecStop",
		"ExecReload",
		"RuntimeDirectory",
		"RuntimeDirectoryMode",
		"Type",
		"Restart",
		"RemainAfterExit",
		"StandardOutput",
		"StandardError",
	]);
	const kept: string[] = [];
	let section = "";
	for (const raw of unitText.split("\n")) {
		const line = raw.trim();
		const head = /^\[(.+)\]$/.exec(line);
		if (head?.[1] !== undefined) {
			section = head[1];
			continue;
		}
		if (section !== "Service" || line === "" || /^[#;]/.test(line)) continue;
		if (drop.has(line.split("=")[0] ?? "")) continue;
		kept.push(line);
	}
	return [
		"[Unit]",
		"Description=neo process-sources proof: the sandbox of neo-helper.service, running one read-only script",
		"",
		"[Service]",
		"Type=oneshot",
		`ExecStart=${opts.execStart}`,
		`StandardOutput=truncate:${opts.stdout}`,
		`StandardError=truncate:${opts.stderr}`,
		...kept,
		"",
	].join("\n");
}
