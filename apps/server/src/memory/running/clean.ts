import type { MemoryNoteKind } from "@neo/shared";

// What a computer or the model of neod hands in; the second pass over it is shared with the plugin (`cleanNote`).

export {
	type CleanNote,
	type CleanSummary,
	cleanNote,
	cleanSummary,
} from "@neo/shared";

export interface IncomingNote {
	/** The id its maker gave it; taken once. */
	id: string;
	at: number;
	kind: MemoryNoteKind;
	/** The subagent whose run it is of. */
	agent?: string;
	title: string;
	text: string;
	files?: string[];
}

export interface IncomingSummary {
	id: string;
	at: number;
	asked: string;
	done: string;
	learned: string;
	next: string;
}
