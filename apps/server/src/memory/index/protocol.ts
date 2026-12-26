import type { MemoryViewRow } from "@neo/shared";
import type { Hit, PieceFilter, PieceKind } from "./store.js";

// What neod and the index process say to each other: each frame is 4 bytes of length and that much JSON, a request with a
// number and the reply with the same number.

/** `next` is the index a rebuild makes beside the one in use. */
export type Generation = "live" | "next";

export interface SessionRef {
	session: string;
	project: string;
	device: string;
}

export type IndexRow = Omit<MemoryViewRow, "kind"> & { kind: PieceKind };

export type WorkerRequest =
	| { op: "wake" }
	| {
			op: "add";
			to: Generation;
			session: SessionRef;
			rows: IndexRow[];
			/** The number of the last row the index has once these are in. */
			upto: number;
	  }
	| { op: "embed"; to: Generation; max: number }
	| { op: "search"; q: string; also?: string; filter: PieceFilter }
	| {
			op: "remove";
			projects: string[];
			sessions: { session: string; project: string }[];
	  }
	| { op: "progress"; to: Generation }
	| { op: "rebuild" }
	| { op: "swap" }
	| { op: "quit" };

export type WorkerReply =
	| {
			ok: true;
			model: "missing" | "loading" | "ready" | "failed";
			/**
			 * A number of this run of the worker, another after a restart. Not the process id: in its PID namespace the index
			 * process is always 1.
			 */
			instance: number;
			/** Of the generation the request names, else of the live one. */
			counts: { pieces: number; meaning: number; unembedded: number };
			embedded?: number;
			hits?: Hit[];
			meaning?: "on" | "loading" | "off";
			/**
			 * `progress`: every session of the generation, absent for `next` when no rebuild is under way. `add`: the session's,
			 * with the row the index really has it up to.
			 */
			sessions?: { session: string; project: string; last: number }[];
	  }
	| { ok: false; code: "no-space" | "damaged" | "failed" };

export const FRAME_MAX = 16 * 1024 * 1024;
