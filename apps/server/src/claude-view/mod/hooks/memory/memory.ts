// The wire types of the device protocol (packages/shared/src/memory.ts) as the mod needs them: the plugin cannot import a
// package. Types only; mod-memory.test.ts holds them against the schemas.

export type MemoryAnswer = "yes" | "facts" | "no" | "later";
export type MemoryKind = "message" | "answer" | "command" | "change" | "read";

export interface MemoryRow {
	uuid: string;
	at: number;
	kind: MemoryKind;
	text: string;
	output?: string;
	outputLeftOut?: true;
	file?: string;
	cut?: true;
	lane?: string;
	typed?: true;
}

/** One note as this computer writes it (packages/shared/src/memory-notes.ts). */
export interface MemoryNoteInput {
	id: string;
	at: number;
	kind: "change" | "found" | "decision" | "problem" | "how-it-works";
	title: string;
	text: string;
	files?: string[];
	agent?: string;
	first?: string;
	last?: string;
	replaces?: string[];
	/** Of a decision: the developer's own sentence, and the row it stands in. */
	quote?: string;
	quoteRow?: string;
}

export interface MemorySummaryInput {
	id: string;
	at: number;
	asked: string;
	done: string;
	learned: string;
	next: string;
}

export interface NotesRequest {
	v: 1;
	localId: string;
	session: string;
	yesAt?: number;
	notes?: MemoryNoteInput[];
	summary?: MemorySummaryInput;
}

/** Why running notes are paused or stopped (packages/shared/src/memory-notes.ts). */
export type MemoryNoteWhy =
	| "plan"
	| "limited"
	| "busy"
	| "failing"
	| "away"
	| "refused"
	| "model"
	| "agents";

/** Numbers and fixed words only. `ago`, `lasts`: in milliseconds. */
export interface NoteStatusRequest {
	v: 1;
	calls: {
		id: string;
		localId: string;
		ago: number;
		input: number;
		output: number;
		plan: boolean;
	}[];
	pauses: {
		id: string;
		localId?: string;
		why: MemoryNoteWhy;
		ago: number;
		lasts?: number;
	}[];
}

export interface HelloRequest {
	v: 1;
	/** The random id of this installation (`installationId`). */
	installation?: string;
	folders: { localId: string; name: string; tooLarge?: true; waits?: true }[];
	/** The No and "Only facts" this computer remembers, said again. `age`: in milliseconds. */
	holds?: {
		localId: string;
		answer: "no" | "facts";
		revision: number;
		age: number;
	}[];
}

/** What a session is told at its start and after a compaction; `had`: the notes the computer still holds. */
export interface SummaryRequest {
	v: 1;
	localId: string;
	had?: { session: string; ids: string[] };
}

export interface HelloProject {
	localId: string;
	answer: MemoryAnswer | null;
	older: boolean | null;
	revision: number;
	take?: true;
	now: number;
	yesAt?: number;
	/** What the same computer said over another connection, or a block on a project of its, which holds this one back. */
	heldBack?: { answer: "no" | "facts" | "blocked"; at?: number };
	/** A No held here once. */
	saidNo?: true;
}

export interface AnswerRequest {
	v: 1;
	localId: string;
	name: string;
	answer: MemoryAnswer;
	older?: boolean;
	repository?: string;
	folder?: string;
}

export interface RowsRequest {
	v: 1;
	localId: string;
	session: string;
	title?: string;
	yesAt?: number;
	rows: MemoryRow[];
	waiting?: number;
}

export type MemoryPrAction =
	| "created"
	| "edited"
	| "merged"
	| "commented"
	| "closed"
	| "reopened"
	| "ready"
	| "draft";

export type MemoryActivityEvent =
	| {
			type: "usage";
			key: string;
			at: number;
			model: string;
			agent: boolean;
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			cost?: number;
	  }
	| {
			type: "limit";
			at: number;
			window: "five_hour" | "seven_day" | "spend_limit";
			percent: number;
			resetsAt?: number;
			account: string;
	  }
	| {
			type: "commit";
			at: number;
			author: string;
			nth: number;
			sha: string;
			branch?: string;
			added: number;
			removed: number;
			files: number;
			subject?: string;
			byClaude: boolean;
	  }
	| {
			type: "pr";
			at: number;
			number: number;
			action: MemoryPrAction;
			url?: string;
	  };

export interface CountRow {
	hour: number;
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface CountsRequest {
	v: 1;
	batch: string;
	hours: CountRow[];
}

export interface ActivityRequest {
	v: 1;
	localId: string;
	session: string;
	yesAt?: number;
	events: MemoryActivityEvent[];
	dropped?: number;
}
