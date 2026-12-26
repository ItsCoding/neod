import type { ProcCounters, ProcSampleResult } from "@neo/shared";

/**
 * Two looks of `proc.sample` turned into what each process did in between (design 3.1.1). When a parent waits for an ended
 * child, the kernel adds the child's whole life to the parent's `/proc/<pid>/io`: uncorrected, a shell or PID 1 would show
 * a burst it never made. So what was last seen of an ended process is taken off the ancestor that received it.
 */

export interface ProcessChange {
	pid: number;
	startTime: number;
	readBytes: number;
	writeBytes: number;
	/** It reaped a child in this window: its bytes may be that child's. */
	ofChildren: boolean;
	ticks: number;
	/** Started since the look before, so the change is its whole count. */
	isNew: boolean;
	/**
	 * `io` was not read, or there is nothing to count from (no whole look before): the two byte numbers are 0 for want
	 * of knowing. See `JudgeProgram.unknownBytes`.
	 */
	unknownBytes: boolean;
}

interface Identity {
	pid: number;
	startTime: number;
}

/** What was last seen of an ended process, waiting for the ancestor that received it. */
export interface Credit extends Identity {
	readBytes: number;
	writeBytes: number;
	faults: number;
	/** By the parent ids of the look it was last seen in, the nearest first. */
	ancestors: Identity[];
}

// ---- The witness (design 3.1.1 rule 5). Proven on a real host (D2): a parent's child faults rose by 3920 for a child
// with 3903. ----
/** How much an ancestor shows to have received between two looks. */
const room = (before: ProcCounters, now: ProcCounters): number[] => [
	now.childFaults - before.childFaults,
];
/** How much of that a credit needs. */
const need = (credit: Credit): number[] => [credit.faults];
/** Whether the kernel added an ended child to this process; `before` is undefined for a new one, which started at 0. */
const reaped = (before: ProcCounters | undefined, now: ProcCounters): boolean =>
	now.childFaults > (before?.childFaults ?? 0);

const same = (a: Identity | undefined, b: Identity): boolean =>
	a !== undefined && a.startTime === b.startTime;

/**
 * How far up an ended process's bytes are looked for. No real tree is this deep; a box says what its processes' parents
 * are, and without a limit a long chain of them costs the square of its length.
 */
const ANCESTORS_MAX = 64;

function creditOf(
	last: ProcCounters,
	seen: (pid: number) => ProcCounters | undefined,
): Credit {
	const ancestors: Identity[] = [];
	const passed = new Set([last.pid]);
	for (
		let p = seen(last.ppid);
		p && !passed.has(p.pid) && ancestors.length < ANCESTORS_MAX;
		p = seen(p.ppid)
	) {
		passed.add(p.pid);
		// the look's own row, not a copy: thousands of ended processes have dozens of ancestors each
		ancestors.push(p);
	}
	return {
		pid: last.pid,
		startTime: last.startTime,
		readBytes: last.io?.readBytes ?? 0,
		writeBytes: last.io?.writeBytes ?? 0,
		faults: last.faults,
		ancestors,
	};
}

const grown = (before: number, now: number): number =>
	Math.max(0, now - before);

/**
 * `pending` are the credits of the call before that nobody could take (the parent was read before it reaped); they are
 * tried once more. A truncated look never says that a missing process has ended.
 */
export function settleEnded(
	previous: ProcSampleResult | null,
	current: ProcSampleResult,
	pending: Credit[],
): { changes: ProcessChange[]; pending: Credit[] } {
	const before = new Map(previous?.processes.map((p) => [p.pid, p]));
	const now = new Map(current.processes.map((p) => [p.pid, p]));
	const complete = previous !== null && !previous.truncated;

	const changes = new Map<number, ProcessChange>();
	for (const p of current.processes) {
		const last = before.get(p.pid);
		const known = same(last, p) ? last : undefined;
		const isNew = !known && complete;
		// Where to count from: the last look, or 0 for a new process. Neither: a baseline, nothing is counted.
		const io = known
			? known.io
			: isNew
				? { readBytes: 0, writeBytes: 0 }
				: null;
		changes.set(p.pid, {
			pid: p.pid,
			startTime: p.startTime,
			readBytes: io && p.io ? grown(io.readBytes, p.io.readBytes) : 0,
			writeBytes: io && p.io ? grown(io.writeBytes, p.io.writeBytes) : 0,
			ofChildren: (known !== undefined || isNew) && reaped(known, p),
			ticks: known ? grown(known.ticks, p.ticks) : isNew ? p.ticks : 0,
			isNew,
			unknownBytes: !(io && p.io),
		});
	}

	// One credit for each process that ended since the look before (one already marked `ended` there gave it then).
	const credits: Credit[] = [];
	for (const last of previous?.processes ?? []) {
		const p = now.get(last.pid);
		if (last.ended || same(p, last)) continue;
		if (p === undefined && current.truncated) continue;
		credits.push(creditOf(last, (pid) => before.get(pid)));
	}
	for (const p of current.processes)
		if (p.ended && previous !== null)
			credits.push(creditOf(p, (pid) => now.get(pid) ?? before.get(pid)));

	// The room each living ancestor still has, filled as credits are placed.
	const rooms = new Map<number, number[]>();
	/** The two looks of a process that is alive in both. */
	const living = (who: Identity): [ProcCounters, ProcCounters] | null => {
		const last = before.get(who.pid);
		const p = now.get(who.pid);
		if (!last || !p || last.ended || p.ended) return null;
		return same(last, who) && same(p, who) ? [last, p] : null;
	};
	const takes = (ancestor: Identity, credit: Credit): boolean => {
		const both = living(ancestor);
		if (!both || !reaped(...both)) return false;
		const [last, p] = both;
		const left = rooms.get(p.pid) ?? room(last, p);
		const needed = need(credit);
		if (needed.some((n, i) => n > (left[i] ?? 0))) return false;
		rooms.set(
			p.pid,
			left.map((l, i) => l - (needed[i] ?? 0)),
		);
		return true;
	};

	const kept: Credit[] = [];
	const ofThisLook = new Set(credits);
	// Parents before their children, then by pid.
	for (const credit of [...pending, ...credits].sort(
		(a, b) => a.ancestors.length - b.ancestors.length || a.pid - b.pid,
	)) {
		const taker = credit.ancestors.find((a) => takes(a, credit));
		const change = taker && changes.get(taker.pid);
		if (change) {
			change.readBytes = grown(credit.readBytes, change.readBytes);
			change.writeBytes = grown(credit.writeBytes, change.writeBytes);
		} else if (ofThisLook.has(credit)) {
			kept.push(credit);
			// The parent may have reaped between the reads of its `stat` and its `io`: then its bytes hold the child's
			// already, with `childFaults` not yet risen. The nearest living ancestor is marked for this look.
			const near = credit.ancestors.find(living);
			const mark = near && changes.get(near.pid);
			if (mark) mark.ofChildren = true;
		}
	}
	return { changes: [...changes.values()], pending: kept };
}
