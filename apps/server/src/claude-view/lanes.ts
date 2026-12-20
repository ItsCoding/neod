import type { AgentMeta } from "./crew.js";
import {
	type ModelLimits,
	type Patch,
	sizeOf,
	type ThreadItem,
} from "./model.js";
import {
	splitPatches,
	type TailRead,
	TranscriptTail,
} from "./transcript-tail.js";
import type { TodoItem } from "./types.js";
import { MESSAGE_BYTES } from "./wire.js";

// One subagent's (or teammate's) transcript, followed while somebody looks at it: its own model, snapshot and patches, on the
// follower's extracted tail. Nothing here probes or scans: the follower decides which lanes exist and passes the path.

export const LANE_LIMITS = {
	windowBytes: 4 * 1024 * 1024,
	readChunkBytes: 1024 * 1024,
	snapshotItems: 300,
	model: { maxItems: 1_500, maxChars: 4_000_000 } satisfies ModelLimits,
} as const;

/** Room in a message for what is not items: the envelope and the todos. */
const ENVELOPE_BYTES = 4096;
/** A file that reads as missing this many polls in a row is gone. */
const GONE_AFTER_MISSES = 2;

export interface LaneSnapshot {
	type: "lane-snapshot";
	sessionId: string;
	agentId: string;
	items: ThreadItem[];
	todos: TodoItem[];
	/** Earlier steps are not shown (the window started inside the file, or older items were evicted). */
	cutBefore: boolean;
	skipped: number;
}
export type LaneCloseReason = "session-changed" | "gone" | "watch-closed";
export type LaneMessage =
	| LaneSnapshot
	| {
			type: "lane-patches";
			sessionId: string;
			agentId: string;
			patches: Patch[];
	  }
	| {
			type: "lane-closed";
			sessionId: string;
			agentId: string;
			reason: LaneCloseReason;
	  };

export class LaneFollower {
	#read: TailRead;
	#sessionId: string;
	#agentId: string;
	#path: string;
	#limits: typeof LANE_LIMITS;
	#tail: TranscriptTail;
	#listeners = new Set<(message: LaneMessage) => void>();
	#chain: Promise<unknown> = Promise.resolve();
	#closed = false;
	#closeReason: LaneCloseReason | null = null;
	#failing = false;
	#misses = 0;

	constructor(
		read: TailRead,
		sessionId: string,
		agentId: string,
		path: string,
		limits: Partial<typeof LANE_LIMITS> = {},
	) {
		this.#read = read;
		this.#sessionId = sessionId;
		this.#agentId = agentId;
		this.#path = path;
		this.#limits = { ...LANE_LIMITS, ...limits };
		this.#tail = this.#fresh();
	}

	#fresh(): TranscriptTail {
		return new TranscriptTail(
			(options) => this.#read(options),
			this.#path,
			this.#agentId,
			{
				initialWindowBytes: this.#limits.windowBytes,
				readChunkBytes: this.#limits.readChunkBytes,
				model: this.#limits.model,
			},
		);
	}

	get failing(): boolean {
		return this.#failing;
	}
	get closed(): boolean {
		return this.#closed;
	}
	/** Why the lane ended, null while it lives. */
	get closeReason(): LaneCloseReason | null {
		return this.#closeReason;
	}
	get agentId(): string {
		return this.#agentId;
	}
	get sessionId(): string {
		return this.#sessionId;
	}

	onMessage(listener: (message: LaneMessage) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(message: LaneMessage): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener(message);
			} catch {
				// a listener that throws does not stop the lane
			}
		}
	}

	#run<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#chain.then(work);
		this.#chain = result.catch(() => {});
		return result;
	}

	/** Reads the first window. The file may not be there yet (the next poll tries again); a read error is thrown. */
	open(): Promise<void> {
		return this.#run(async () => {
			if (this.#closed) return;
			await this.#tail.load();
		});
	}

	snapshot(): LaneSnapshot {
		const model = this.#tail.model;
		const todos = model.summary.todos[this.#agentId] ?? [];
		const budget = MESSAGE_BYTES - ENVELOPE_BYTES - sizeOf(todos);
		const page = model.newest(
			this.#agentId,
			this.#limits.snapshotItems,
			Math.max(1, budget),
		);
		return {
			type: "lane-snapshot",
			sessionId: this.#sessionId,
			agentId: this.#agentId,
			items: page.items,
			todos,
			cutBefore: this.#tail.windowStart > 0 || model.evicted > 0 || page.more,
			skipped: this.#tail.skipped,
		};
	}

	#emitPatches(patches: Patch[]): void {
		if (patches.length === 0) return;
		const { batches, dropped } = splitPatches(
			patches,
			MESSAGE_BYTES - ENVELOPE_BYTES,
		);
		for (const batch of batches)
			this.#emit({
				type: "lane-patches",
				sessionId: this.#sessionId,
				agentId: this.#agentId,
				patches: batch,
			});
		if (dropped) this.#emit(this.snapshot());
	}

	#missed(): void {
		this.#misses += 1;
		if (this.#misses >= GONE_AFTER_MISSES) this.close("gone");
	}

	/** One read of what was appended; calls never overlap. A failure marks the lane `failing` and nothing else. */
	pollOnce(): Promise<void> {
		return this.#run(async () => {
			if (this.#closed) return;
			try {
				if (!this.#tail.opened) {
					const loaded = await this.#tail.load(true);
					this.#failing = false;
					if (loaded === null) return this.#missed();
					this.#misses = 0;
					if (this.#tail.windowStart > 0) this.#emit(this.snapshot());
					else this.#emitPatches(loaded);
					return;
				}
				const polled = await this.#tail.poll();
				this.#failing = false;
				if (polled.missing) return this.#missed();
				this.#misses = 0;
				if (polled.replaced) {
					this.#tail = this.#fresh();
					await this.#tail.load();
					this.#emit(this.snapshot());
					return;
				}
				this.#emitPatches(polled.patches);
			} catch {
				this.#failing = true;
			}
		});
	}

	/** A nested agent's meta: patches the Agent call inside this lane that started it. Nothing changed: nothing is sent. */
	link(agentId: string, meta: AgentMeta): void {
		if (this.#closed) return;
		this.#emitPatches(this.#tail.model.linkSubagent(agentId, meta));
	}

	/** Emits `lane-closed` once and stops reading. The rows stay with whoever holds them. */
	close(reason: LaneCloseReason): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#closeReason = reason;
		this.#emit({
			type: "lane-closed",
			sessionId: this.#sessionId,
			agentId: this.#agentId,
			reason,
		});
		this.#listeners.clear();
	}
}
