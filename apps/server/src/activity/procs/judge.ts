import type {
	HeldFile,
	HolderCertainty,
	ShareJudgement,
	TrafficDirection,
} from "@neo/shared";

/**
 * Which program probably causes a share's traffic (design 3.6). The kernel does not say it: share totals are one thing,
 * a process's bytes (all disks and shares together) another, and the open files a third. A program is the processes of
 * one app with one name, their bytes and files added up. Where the evidence leaves room, the answer is "possible".
 */

/** Written data reaches the NAS up to this much later (design 13.2). */
export const WRITE_BACK_MS = 35_000;
/** The part of the share's bytes, moved and counted, that can be called a cause. */
export const REAL_PART = 1 / 4;
/** Without a moved position the program's own bytes must match the share's, from half to double. */
export const FIT = [1 / 2, 2] as const;
export const WEAK_PART = 1 / 20;
/** Below this nothing is judged by bytes alone. */
export const BYTES_FLOOR = 1024 * 1024;
/** "Twice" and "half" between two programs. */
export const RIVAL = 2;
/** What fitting bytes give; set to "possible" if it proves wrong in practice. */
export const FITS_GIVES: "likely" | "possible" = "likely";
/** Check requests one `mount.status` probe of neod raises: one FSSTAT (design 13.3). */
export const NEOD_CHECK_OPS = 1;

export interface JudgeShare {
	/** The share group's label. */
	share: string;
	readBytes: number;
	writeBytes: number;
	/** The window and the `WRITE_BACK_MS` before it. */
	writeBytesSpan: number;
	dataOps: number;
	listOps: number;
	checkOps: number;
	/** How often neod's own share check ran in the window. */
	neodChecks: number;
}

export interface JudgeFile {
	kind: HeldFile["kind"];
	access: HeldFile["access"];
	/** Open at a look of the window, not only in the time before it. */
	inWindow: boolean;
	/** How far the position moved forward (`movedBytes`), in the window and in the span. */
	movedBytes: number;
	movedBytesSpan: number;
}

export interface JudgeProgram {
	key: string;
	readBytes: number;
	/** The part of `readBytes` that may be an ended child's. */
	readOfChildren: number;
	writeBytes: number;
	writeBytesSpan: number;
	writeOfChildrenSpan: number;
	/**
	 * Its bytes are not all known: the four numbers above are not the whole, and a moved position proves little. One
	 * flag for the program and the whole span, so true when it holds for ANY of its processes in ANY look of the span:
	 * a change marked `unknownBytes` (`io` not read, or no whole look before to count from), a holder with no change in
	 * the sample at all (a truncated look), or a look so long after the one before that the bytes cover more time than
	 * the share's. Not for a process that ended between two whole looks: what it did until the last one is known, and it
	 * may still be the likely writer while its data goes out.
	 */
	unknownBytes: boolean;
	/** The shares it had something open on in the span, one entry per share. */
	holds: { share: string; files: JudgeFile[] }[];
}

export interface JudgeWindow {
	shares: JudgeShare[];
	programs: JudgeProgram[];
	/**
	 * Holders or their files may be missing from ANY look of the span: it was truncated, or a holder's regular files are
	 * not all listed (`more` > 0 and the last listed one is a regular file). Nobody is "likely" then, as the one that was
	 * not seen may be the one.
	 */
	partial: boolean;
	/**
	 * A disk counter read did not come back in some look of the span. Every share is then `partial` (so "nobody" reads
	 * as "could not look"), but "likely" stays where it can be given: the process without counters has `unknownBytes`,
	 * which keeps it from being likely, and keeps others from it on the shares it holds files of.
	 */
	ioHeldUp?: boolean;
}

// ---- how far positions moved ----

export interface MovedFile {
	mountPoint: string;
	below: string;
	kind: HeldFile["kind"];
	access: HeldFile["access"];
	movedBytes: number;
}

/**
 * A path that is open several times counts once, with the largest movement, reading and writing apart. For the files of
 * one process, and again for those of all processes of one program.
 *
 * Call it for one share group at a time: a path says nothing about its share, and two binds can show the same one. What
 * merges wrongly (that, and the deleted files of one mount, which have no path) only counts too little.
 */
export function oncePerPath(files: readonly MovedFile[]): MovedFile[] {
	const paths = new Map<
		string,
		{ file: MovedFile; read: number | null; write: number | null }
	>();
	for (const file of files) {
		const key = `${file.kind} ${file.mountPoint} ${file.below}`;
		const path = paths.get(key) ?? { file, read: null, write: null };
		paths.set(key, path);
		if (file.access !== "write" && file.access !== null)
			path.read = Math.max(path.read ?? 0, file.movedBytes);
		if (file.access !== "read" && file.access !== null)
			path.write = Math.max(path.write ?? 0, file.movedBytes);
	}
	return [...paths.values()].flatMap(({ file, read, write }) => {
		// no access at all: a working folder
		if (read === null && write === null) return [file];
		if (read === write)
			return [{ ...file, access: "readwrite", movedBytes: read ?? 0 }];
		const out: MovedFile[] = [];
		if (read !== null) out.push({ ...file, access: "read", movedBytes: read });
		if (write !== null)
			out.push({ ...file, access: "write", movedBytes: write });
		return out;
	});
}

/**
 * The forward movement of each file of one process between two looks: the same fd, mount point and path. `before` is what
 * the process held at the previous look (empty: nothing), null when there was no such look. `partial`: that look was
 * truncated or did not list all of the process's files, so a file not in it need not be new. A new file counts from 0,
 * unless opened to append; so does not one that is deleted, as its path is gone and it may be an old one. A look long
 * after the one before is no look before (null): the movement would cover more time than the share's bytes.
 */
export function movedBytes(
	before: readonly HeldFile[] | null,
	now: readonly HeldFile[],
	partial: boolean,
): MovedFile[] {
	const id = (f: HeldFile) => `${f.fd} ${f.mountPoint} ${f.below}`;
	const last = new Map(before?.map((f) => [id(f), f]));
	const fresh = before !== null && !partial;
	return oncePerPath(
		now.map((f) => {
			const old = last.get(id(f));
			const from = old ? old.pos : fresh && !f.append && !f.deleted ? 0 : null;
			return {
				mountPoint: f.mountPoint,
				below: f.below,
				kind: f.kind,
				access: f.access,
				movedBytes:
					f.kind === "file" && f.pos !== null && from !== null
						? Math.max(0, f.pos - from)
						: 0,
			};
		}),
	);
}

// ---- the rule ----

/** What differs between the directions: reads are compared in the window, writes in the window and the 35 s before. */
const WAYS = {
	read: {
		now: (s: JudgeShare) => s.readBytes,
		total: (s: JudgeShare) => s.readBytes,
		bytes: (p: JudgeProgram) => p.readBytes,
		ofChildren: (p: JudgeProgram) => p.readOfChildren,
		moved: (f: JudgeFile) => f.movedBytes,
		open: (f: JudgeFile) => f.inWindow,
	},
	write: {
		now: (s: JudgeShare) => s.writeBytes,
		total: (s: JudgeShare) => s.writeBytesSpan,
		bytes: (p: JudgeProgram) => p.writeBytesSpan,
		ofChildren: (p: JudgeProgram) => p.writeOfChildrenSpan,
		moved: (f: JudgeFile) => f.movedBytesSpan,
		open: (_f: JudgeFile) => true,
	},
};

/** What the program has open on the share in the direction's span; null for nothing. */
function filesOn(
	program: JudgeProgram,
	share: string,
	way: TrafficDirection,
): JudgeFile[] | null {
	const files = program.holds.find((h) => h.share === share)?.files;
	if (!files) return null;
	const open = files.filter(WAYS[way].open);
	// A holder whose files did not fit the answer is still a holder.
	return open.length > 0 || files.length === 0 ? open : null;
}

/**
 * Whether a file's movement can be traffic of the program that holds it: a position that moved much further than the
 * program's own bytes was sought (a resumed film, the end of an archive, a renamed or inherited descriptor).
 */
export const couldBeTraffic = (moved: number, ownBytes: number): boolean =>
	moved <= RIVAL * ownBytes;

interface Named {
	certainty: "likely" | "possible";
	moved: boolean;
}

/** One direction of one share: who is likely or possible, by program key. */
function judgeWay(
	way: TrafficDirection,
	share: JudgeShare,
	window: JudgeWindow,
): Map<string, Named> {
	const named = new Map<string, Named>();
	const { now, total, bytes, ofChildren, moved } = WAYS[way];
	// A window without data in this direction names nobody.
	if (now(share) <= 0) return named;
	const S = total(share);
	const busy = window.shares.filter(
		(s) => s.share !== share.share && total(s) > 0,
	);

	const rows = window.programs.flatMap((program) => {
		const files = filesOn(program, share.share, way);
		if (!files) return [];
		const b = bytes(program);
		const own = Math.max(0, b - ofChildren(program));
		// only regular files opened for this direction can carry its bytes
		const usable = files.filter(
			(f) =>
				f.kind === "file" && (f.access === way || f.access === "readwrite"),
		);
		const unknown = program.unknownBytes;
		const movement = (files: JudgeFile[]) =>
			files.reduce((sum, f) => sum + moved(f), 0);
		// How far it can have moved by traffic, if it read or wrote `of`: no file further than that allows, nor all together.
		const within = (of: number) =>
			Math.min(
				RIVAL * of,
				movement(usable.filter((f) => couldBeTraffic(moved(f), of))),
			);
		// With unknown bytes no jump can be told from traffic.
		const m = unknown ? movement(usable) : within(own);
		// What speaks for the program is judged on the bytes that are surely its own; what speaks against naming another,
		// on all it can be. So doubt about one program never helps another.
		const roomToFit = S >= BYTES_FLOOR && usable.length > 0 && b >= S * FIT[0];
		const couldFit = roomToFit && own <= S * FIT[1];
		const fits =
			!unknown &&
			roomToFit &&
			own >= S * FIT[0] &&
			b <= S * FIT[1] &&
			!busy.some((s) => filesOn(program, s.share, way) !== null);
		return [
			{
				key: program.key,
				b,
				own,
				m,
				worked: !unknown && m >= S * REAL_PART && b >= S * REAL_PART,
				reach: b >= S * REAL_PART ? within(b) : 0,
				fits,
				// Whether it speaks against a mover: with unknown bytes it can have read or written anything.
				outdoes: (mover: number) =>
					unknown ? usable.length > 0 : couldFit && b >= RIVAL * mover,
				weak: b >= S * WEAK_PART,
				movedNow: usable.some(
					(f) => f.movedBytes > 0 && (unknown || couldBeTraffic(moved(f), own)),
				),
				unknown,
				// Movement alone, as far as a mover's: it could be the one.
				blindMover: unknown && m >= S * REAL_PART,
			},
		];
	});

	const [first] = rows.filter((r) => r.worked).sort((a, b) => b.m - a.m);
	const somebodyMoved = rows.some((r) => r.reach >= S * REAL_PART);
	let likely: { key: string; certainty: "likely" | "possible" } | null = null;
	if (first) {
		const rival = Math.max(
			0,
			...rows
				.filter((r) => r !== first && r.reach >= S * REAL_PART)
				.map((r) => r.reach),
		);
		const clear = first.m >= RIVAL * rival;
		// Bytes that may be an ended child's make at most "possible".
		const owned = first.own >= S * REAL_PART;
		const outdone = rows.some((r) => r !== first && r.outdoes(first.b));
		if (clear && owned && !outdone && !window.partial)
			likely = { key: first.key, certainty: "likely" };
	} else if (
		!somebodyMoved &&
		!window.partial &&
		!rows.some((r) => r.unknown)
	) {
		const sole = rows.find(
			(r) => r.fits && !rows.some((o) => o !== r && o.b >= r.own / RIVAL),
		);
		if (sole) likely = { key: sole.key, certainty: FITS_GIVES };
	}

	for (const r of rows) {
		const certainty =
			r.key === likely?.key
				? likely.certainty
				: r.worked || r.fits || r.weak || r.blindMover
					? "possible"
					: null;
		if (certainty)
			named.set(r.key, { certainty, moved: r.worked && r.movedNow });
	}
	return named;
}

const RANK: Record<HolderCertainty, number> = {
	likely: 2,
	possible: 1,
	open: 0,
};

function trafficOf(share: JudgeShare): ShareJudgement["traffic"] {
	if (share.readBytes > 0 || share.writeBytes > 0) return "data";
	if (
		share.listOps > 0 ||
		share.dataOps > 0 ||
		share.checkOps > share.neodChecks * NEOD_CHECK_OPS
	)
		return "requests";
	return share.neodChecks > 0 && share.checkOps > 0 ? "neod-check" : "none";
}

function judgeShare(share: JudgeShare, window: JudgeWindow): ShareJudgement {
	const read = judgeWay("read", share, window);
	const write = judgeWay("write", share, window);
	// Of two equal certainties the direction that moved more bytes on the share.
	const ways: [TrafficDirection, Map<string, Named>][] = [
		["read", read],
		["write", write],
	];
	if (share.writeBytes > share.readBytes) ways.reverse();

	const holders = window.programs.flatMap((program) => {
		if (!program.holds.some((h) => h.share === share.share)) return [];
		let holder: ShareJudgement["holders"][number] = {
			key: program.key,
			certainty: "open",
			direction: null,
			moved: false,
			alsoPossible: null,
		};
		for (const [direction, named] of ways) {
			const own = named.get(program.key);
			if (own && RANK[own.certainty] > RANK[holder.certainty])
				holder = { ...holder, direction, ...own };
		}
		if (holder.certainty === "likely")
			for (const [direction, named] of ways)
				if (named.get(program.key)?.certainty === "possible")
					holder.alsoPossible = direction;
		// Somebody who closed everything before the window is listed only when named for a write that is still going out.
		if (holder.certainty === "open" && !filesOn(program, share.share, "read"))
			return [];
		return [{ holder, program }];
	});
	holders.sort(
		(a, b) =>
			RANK[b.holder.certainty] - RANK[a.holder.certainty] ||
			b.program.readBytes +
				b.program.writeBytes -
				(a.program.readBytes + a.program.writeBytes) ||
			a.holder.key.localeCompare(b.holder.key),
	);

	const traffic = trafficOf(share);
	const best = holders[0]?.holder.certainty;
	const named = best === "likely" || best === "possible" ? best : "nobody";
	const partial =
		window.partial ||
		window.ioHeldUp === true ||
		window.programs.some(
			(p) => p.unknownBytes && p.holds.some((h) => h.share === share.share),
		);
	// After a partial look nothing is said about "the programs": the one that was not read may be the one.
	let reason: ShareJudgement["reason"] = null;
	if (named === "nobody" && (traffic === "data" || traffic === "requests"))
		reason = partial
			? "partial-list"
			: holders.length === 0
				? "nobody-open"
				: holders.some(
							({ program: p }) => p.readBytes > 0 || p.writeBytesSpan > 0,
						)
					? "no-fit"
					: "idle";
	return {
		share: share.share,
		traffic,
		named,
		reason,
		partial,
		holders: holders.map((h) => h.holder),
	};
}

export function judge(window: JudgeWindow): ShareJudgement[] {
	return window.shares.map((share) => judgeShare(share, window));
}
