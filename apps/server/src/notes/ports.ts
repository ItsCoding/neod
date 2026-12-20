// What the attachments and the JSON backup need from the note store and the Yjs documents. The real
// implementations (store.ts, sync.ts of N1) are wired in by the controller; tests use fakes.

export interface NoteTreeNode {
	id: string;
	parentId: string | null;
	kind: "folder" | "page";
	title: string;
	/** Epoch ms when the note (or an ancestor) was trashed, else null. */
	trashedAt: number | null;
	/** Normalised tags; written to the backup file when present. */
	tags?: string[];
	/** Epoch ms; written to the backup file when present. */
	createdAt?: number;
	updatedAt?: number;
}

export interface NoteTreeReader {
	/** Every note (live and trashed), in any order. */
	nodes(): NoteTreeNode[];
	get(id: string): NoteTreeNode | null;
}

export interface NoteContentSource {
	/** The Plate/Slate JSON of the note's content, or null when the note has no content yet. */
	slateJson(id: string): Promise<unknown[] | null>;
}
