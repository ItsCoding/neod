import type { RunState } from "@neo/shared";
import { and, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantChat, assistantRun } from "../db/schema.js";

// The one run slot of the server (spec 2.4). At most one run is active in the whole process: a run that waits for an approval keeps
// the slot (it holds a machine and an open step), and a new run is refused while one is stopping. The slot is in memory; the run rows
// (`assistant_run`) are what survives a restart, and `sweepInterrupted` marks them at start-up.

/** Who holds the slot. `runId` is null while the turn is still starting. */
export interface SlotView {
	chatId: string;
	runId: string | null;
	state: RunState;
}

export type ClaimResult =
	| { ok: true }
	| {
			ok: false;
			/** `busy`: another chat runs. `answering`: this chat runs already. `stopping`: a run is being stopped. */
			reason: "busy" | "answering" | "stopping";
			owner: SlotView;
	  };

/** What the slot needs of a started run. */
export interface SlotRun {
	stop(): void;
	/** Settles when the run has ended and everything it produced is stored. Never rejects. */
	done: Promise<unknown>;
}

const HOLDING: ReadonlySet<RunState> = new Set([
	"running",
	"waiting",
	"paused",
]);

export function createSlot(onChange?: (view: SlotView | null) => void) {
	let current: (SlotView & { run?: SlotRun; stopRequested: boolean }) | null =
		null;
	const view = (): SlotView | null =>
		current && {
			chatId: current.chatId,
			runId: current.runId,
			state: current.state,
		};
	const changed = () => onChange?.(view());
	const stopChat = (chatId: string): boolean => {
		if (!current || current.chatId !== chatId) return false;
		if (current.stopRequested) return true;
		current.stopRequested = true;
		current.state = "stopping";
		current.run?.stop();
		changed();
		return true;
	};

	return {
		/** Reserves the slot for a chat. Refused while another chat runs, while this one runs, and while a run stops. */
		claim(chatId: string): ClaimResult {
			if (current) {
				const reason =
					current.state === "stopping"
						? "stopping"
						: current.chatId === chatId
							? "answering"
							: "busy";
				return { ok: false, reason, owner: view() as SlotView };
			}
			current = { chatId, runId: null, state: "running", stopRequested: false };
			changed();
			return { ok: true };
		},

		/** The turn is going: from here Stop reaches it. A Stop that came while it started is carried out now. */
		start(chatId: string, runId: string, run: SlotRun): void {
			if (!current || current.chatId !== chatId) return;
			current.runId = runId;
			current.run = run;
			if (current.stopRequested) run.stop();
			changed();
		},

		/**
		 * The run changed state (from the turn, or the owner's pause). A run that is stopping stays stopping until it ends: the turn
		 * writes `running` again after an approval, and that must not reopen the slot to a new run.
		 */
		setState(chatId: string, state: RunState): void {
			if (!current || current.chatId !== chatId) return;
			if (current.state === "stopping" && HOLDING.has(state)) return;
			if (current.state === state) return;
			current.state = state;
			changed();
		},

		/**
		 * Stop for the chat that holds the slot. Works in every phase: while the turn is starting (carried out as soon as it exists),
		 * while the model writes, while a tool runs and while an approval waits. False when the chat does not hold the slot.
		 */
		stop: stopChat,

		/** Frees the slot (the run is over, or it never started). */
		release(chatId: string): void {
			if (!current || current.chatId !== chatId) return;
			current = null;
			changed();
		},

		current: view,

		holds(chatId: string): boolean {
			return current?.chatId === chatId;
		},

		/** Stops the run, if any, and waits for it to be stored, for a bounded time (shutdown). */
		async stopAll(waitMs = 5_000): Promise<void> {
			const held = current;
			if (!held) return;
			stopChat(held.chatId);
			const limit = new Promise<void>((resolve) => {
				setTimeout(resolve, waitMs).unref();
			});
			await Promise.race([held.run?.done, limit]);
		},
	};
}

export type Slot = ReturnType<typeof createSlot>;

/**
 * At start-up, runs that were active when the server stopped are over: they become `interrupted` (never resumed), their chats go
 * back to `idle`, and the "needs you" mark of those chats is cleared (an approval that waited is gone with the process). Returns
 * how many runs it ended.
 */
export function sweepInterrupted(db: Db, now: number): number {
	return db.transaction((tx) => {
		const active = tx
			.update(assistantRun)
			.set({ state: "interrupted", endedAt: now })
			.where(
				and(
					isNull(assistantRun.endedAt),
					inArray(assistantRun.state, [
						"running",
						"waiting",
						"paused",
						"stopping",
					]),
				),
			)
			.returning({ chatId: assistantRun.chatId })
			.all();
		// Every chat that is not idle belongs to a run that cannot go on: also a chat whose run row is missing.
		tx.update(assistantChat)
			.set({ state: "idle", needsYou: false })
			.where(ne(assistantChat.state, "idle"))
			.run();
		return active.length;
	});
}
