import type { ClaudeReadResult } from "@neo/host";
import { type ModelLimits, type Patch, SessionModel, sizeOf } from "./model.js";
import { parseLine, parseOversizeHead } from "./parse.js";
import {
	createOffsetSplitter,
	dropPartialFirstLine,
	type OffsetSplitter,
	planTail,
	type TailState,
} from "./tail.js";
import type { Lane, ViewEvent } from "./types.js";

// The window + poll + split logic of one transcript file, shared by the follower (the session's main file) and the lanes (a
// subagent's or a teammate's file): read the last window once, then what was appended, fold the lines into a SessionModel, and say
// when the file was replaced. All I/O is the `read` function it is given.

export type TailRead = (options: {
	path: string;
	from: number;
	maxBytes: number;
	fromEnd?: boolean;
}) => Promise<ClaudeReadResult | null>;

export interface TailLimits {
	/** The first read of a transcript: only its last this many bytes. */
	initialWindowBytes: number;
	/** The most bytes of one poll read (a poll repeats while a read came back full). */
	readChunkBytes: number;
	model: ModelLimits;
}

/** A poll that keeps reading full chunks stops after this many, so one poll cannot run for ever on a file that grows fast. */
const MAX_READS_PER_POLL = 64;

/** A patch that is too big for one message loses its heaviest optional parts; null when nothing helps. */
export function fit(patch: Patch, limit: number): Patch | null {
	if (sizeOf(patch) <= limit) return patch;
	const cut = (text: string) => text.slice(0, 50_000);
	const slim = structuredClone(patch);
	const target =
		slim.op === "append" && slim.item.kind === "tool-call"
			? slim.item
			: slim.op === "patch"
				? slim.changes
				: null;
	if (target && "result" in target && target.result) {
		delete target.result.view;
		target.result.text = cut(target.result.text);
	}
	if (slim.op === "append" && slim.item.kind === "tool-call")
		slim.item.input = null;
	else if (slim.op === "append" && "text" in slim.item)
		slim.item.text = cut(slim.item.text);
	return sizeOf(slim) <= limit ? slim : null;
}

/**
 * Patches in batches that each fit `limit` bytes of JSON (one message). `dropped`: a patch fit nowhere, even slimmed down: the
 * viewers must get the whole state instead.
 */
export function splitPatches(
	patches: Patch[],
	limit: number,
): { batches: Patch[][]; dropped: boolean } {
	const batches: Patch[][] = [];
	let batch: Patch[] = [];
	let size = 0;
	let dropped = false;
	const flush = () => {
		if (batch.length > 0) batches.push(batch);
		batch = [];
		size = 0;
	};
	for (const patch of patches) {
		const fitted = fit(patch, limit);
		if (!fitted) {
			dropped = true;
			continue;
		}
		const bytes = sizeOf(fitted) + 1;
		if (batch.length > 0 && size + bytes > limit) flush();
		batch.push(fitted);
		size += bytes;
	}
	flush();
	return { batches, dropped };
}

export class TranscriptTail {
	readonly model: SessionModel;
	#read: TailRead;
	#path: string;
	#lane: Lane;
	#limits: TailLimits;
	#onEvents: ((events: ViewEvent[]) => void) | undefined;
	#state: TailState | null = null;
	#splitter: OffsetSplitter = createOffsetSplitter(0);
	#windowStart = 0;
	#skipped = 0;
	#latestVersion: string | undefined;

	constructor(
		read: TailRead,
		path: string,
		lane: Lane,
		limits: TailLimits,
		onEvents?: (events: ViewEvent[]) => void,
	) {
		this.#read = read;
		this.#path = path;
		this.#lane = lane;
		this.#limits = limits;
		this.#onEvents = onEvents;
		this.model = new SessionModel(limits.model);
	}

	/** The file offset of the first line of the initial window. */
	get windowStart(): number {
		return this.#windowStart;
	}
	/** Lines that could not be read (broken JSON, unknown record type, too long). */
	get skipped(): number {
		return this.#skipped;
	}
	get latestVersion(): string | undefined {
		return this.#latestVersion;
	}
	/** The window was read: the file exists. */
	get opened(): boolean {
		return this.#state !== null;
	}
	/** The inode of the file as the last read saw it. */
	get ino(): string | number | bigint | undefined {
		return this.#state?.ino;
	}

	/** Reads the last window of the file into the model. Null when the file does not exist yet. `notify`: these lines are new. */
	async load(notify = false): Promise<Patch[] | null> {
		const read = await this.#read({
			path: this.#path,
			from: 0,
			maxBytes: this.#limits.initialWindowBytes,
			fromEnd: true,
		});
		if (!read) return null;
		let bytes = read.bytes;
		let begin = read.start;
		if (read.start > 0) {
			const dropped = dropPartialFirstLine(bytes);
			bytes = dropped.rest;
			begin += dropped.dropped;
		}
		this.#state = { ino: read.ino, offset: read.start + read.bytes.length };
		this.#windowStart = begin;
		this.#splitter = createOffsetSplitter(begin);
		return this.#feed(bytes, notify);
	}

	/**
	 * Reads what was appended (repeats while a read comes back full). `replaced`: the file was replaced or shrank, nothing was
	 * folded, the caller starts a fresh tail. `missing`: the file is not there (yet, or any more).
	 */
	async poll(): Promise<{
		patches: Patch[];
		replaced: boolean;
		missing: boolean;
	}> {
		const patches: Patch[] = [];
		for (let i = 0; i < MAX_READS_PER_POLL; i++) {
			const state = this.#state as TailState;
			const read = await this.#read({
				path: this.#path,
				from: state.offset,
				maxBytes: this.#limits.readChunkBytes,
			});
			if (!read) return { patches, replaced: false, missing: i === 0 };
			const plan = planTail(state, { ino: read.ino, size: read.size });
			if (plan.action === "read" && plan.replaced)
				return { patches: [], replaced: true, missing: false };
			this.#state = { ino: read.ino, offset: read.start + read.bytes.length };
			patches.push(...this.#feed(read.bytes, true));
			if (read.bytes.length < this.#limits.readChunkBytes) break;
		}
		return { patches, replaced: false, missing: false };
	}

	#feed(bytes: Buffer, notify: boolean): Patch[] {
		const out: Patch[] = [];
		const seen: ViewEvent[] = [];
		const { lines, heads } = this.#splitter.push(bytes);
		// a line too long to parse still shows the tool calls its start names: those are not "unread" lines. Lines and heads
		// are folded in file order.
		const recovered = heads.map((h) => ({
			offset: h.offset,
			events: parseOversizeHead(h.head, h.bytes, this.#lane),
		}));
		this.#skipped += recovered.filter((r) => r.events.length === 0).length;
		const fold = (events: ViewEvent[], offset: number) => {
			for (const event of events) {
				out.push(...this.model.apply(event, offset));
				if (notify) seen.push(event);
			}
		};
		let next = 0;
		for (const line of lines) {
			for (; next < recovered.length; next++) {
				const r = recovered[next] as (typeof recovered)[number];
				if (r.offset > line.offset) break;
				fold(r.events, r.offset);
			}
			const parsed = parseLine(line.text, this.#lane);
			if (
				parsed.skipped === "bad-json" ||
				parsed.skipped === "unknown-type" ||
				parsed.skipped === "oversize"
			)
				this.#skipped += 1;
			if (parsed.version) this.#latestVersion = parsed.version;
			fold(parsed.events, line.offset);
		}
		for (; next < recovered.length; next++) {
			const r = recovered[next] as (typeof recovered)[number];
			fold(r.events, r.offset);
		}
		if (seen.length > 0) this.#onEvents?.(seen);
		return out;
	}
}
