/**
 * What happened to notes, for the parts that react to it: the sync socket closes sockets of a page that went to the
 * trash, and N2's JSON backup re-exports what changed. Listeners run in the caller's turn and a listener that throws is
 * ignored, so a slow or broken subscriber never stops an edit.
 */
export interface NotesChange {
	/**
	 * `content`: the text of a page was changed and saved. `tree`: a title, place or tag changed (create, rename, move, tags).
	 * `trashed` / `restored` / `deleted`: the lifecycle of a note and its subtree (`ids` lists all of them).
	 */
	kind: "content" | "tree" | "trashed" | "restored" | "deleted";
	ids: string[];
}

export interface NotesEvents {
	emit(change: NotesChange): void;
	/** Returns the function that removes the listener. */
	subscribe(listener: (change: NotesChange) => void): () => void;
}

export function createNotesEvents(): NotesEvents {
	const listeners = new Set<(change: NotesChange) => void>();
	return {
		emit(change) {
			for (const listener of [...listeners]) {
				try {
					listener(change);
				} catch {
					// A subscriber's failure is its own.
				}
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

/** Who an edit shows as in the page while it happens (the awareness `data` of a peer: a name and a colour). */
export interface NotesAuthor {
	name: string;
	color: string;
}

/**
 * The server-side way to change the text of a page that editors may have open (the Assistant's notes tools). It works on the
 * same document the sync socket serves, so the change is saved first and relayed to every open editor like an editor's own.
 */
export interface NotesLive {
	/**
	 * Runs `change` on the shared type `content` of a live page (not trashed, not a folder) in one transaction. The page is saved,
	 * the open editors are told, the search text is brought up to date, and `author` (if any) shows as a present peer for a
	 * few seconds.
	 * Throws NeoError NOT_FOUND for a page that is not live (or when the feature is off) and INVALID for a page too big to change.
	 */
	edit(
		id: string,
		author: NotesAuthor | null,
		change: (content: import("yjs").XmlText) => void,
		/**
		 * Set for the restore of a version by the device `device`: `before` gets the page as it is, with when and by whom it was
		 * changed last, and keeps it; when it throws nothing is changed. Without this the change counts as the Assistant's.
		 */
		restore?: {
			device: string;
			before(
				content: import("yjs").XmlText,
				last: { at: number; device: string },
			): void;
		},
		/**
		 * `quiet`: the change is neod's own empty reference elements (Memory's pages), not a change of the text: no version is
		 * kept for it and the page's last change stays who made it.
		 */
		options?: { quiet?: boolean },
	): void;
}

/** What `AppServices.notes` holds when the feature is on. */
export interface NotesService {
	store: import("./store.js").NotesStore;
	events: NotesEvents;
	/** The kept versions of pages. Absent where a test only needs the tree. */
	versions?: import("./versions.js").NoteVersions;
	/** Notes databases. Absent where a test only needs the tree. */
	databases?: import("./databases.js").NoteDatabases;
	/** Which page names what. Absent where a test only needs the tree. */
	mentions?: import("./mentions.js").MentionIndex;
	/** Reminders of to-dos. */
	reminders?: import("./db-reminders.js").Reminders;
	/** The server-side editor of open pages; present once the sync socket is registered (feature on). */
	live?: NotesLive;
	/**
	 * The attachments, the JSON backup and the storage status over one storage root (N2). Absent where a test only needs
	 * the tree: the router then reports an unconfigured storage and has no files to purge.
	 */
	files?: import("./status.js").NotesFilesService;
	/** The NAS shares the storage can be chosen from. Absent: none can be chosen. */
	nas?: import("./storage.js").NotesNas;
	/** Keeps the bind mount of the chosen share's Notes folder in line with the setting. Absent: nothing to bind (tests). */
	bind?: import("./bind.js").NotesBindControl;
}
