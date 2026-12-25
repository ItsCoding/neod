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

export interface HelloRequest {
	v: 1;
	folders: { localId: string; name: string; tooLarge?: true; waits?: true }[];
}

export interface HelloProject {
	localId: string;
	answer: MemoryAnswer | null;
	older: boolean | null;
	revision: number;
	take?: true;
	now: number;
	yesAt?: number;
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
