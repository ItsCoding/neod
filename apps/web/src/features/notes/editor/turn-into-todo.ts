// "Turn into to-do list": lines of a check list move out of the page into a database that stands where they stood.
// The order matters, because the owner's text leaves the page:
//   1. everything the server has of the page is here, and it has ours (`catchUp`); offline nothing starts
//   2. the server makes the database, all of it or nothing; the page is untouched until its answer is here
//   3. caught up again: only if the lines are still what was sent are they replaced, in one step of the undo
// An undo of that step puts the database into the trash again, unless somebody changed it since.
import type {
	NotesDbDiscardListInput,
	NotesDbFromListInput,
	NotesDbFromListResult,
} from "@neo/shared";
import type { Path, PathRef, TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { type CheckList, collectCheckList, type ListBlock } from "./check-list";
import { DATABASE_BLOCK } from "./database-element";

/** `ok`: in step with the server. `offline`: no answer from it. `left`: the page was closed. */
export type CaughtUp = "ok" | "offline" | "left";

export type ToastAction = { label: string; onClick: () => void };

export type TurnDeps = {
	api: {
		fromList(input: NotesDbFromListInput): Promise<NotesDbFromListResult>;
		discardList(input: NotesDbDiscardListInput): Promise<{ trashed: boolean }>;
		returnList(input: { id: string }): Promise<{ stamp: string }>;
	};
	noteId: string;
	noteTitle: string;
	catchUp(): Promise<CaughtUp>;
	notify(
		message: string,
		kind: "error" | "info" | "success",
		action?: ToastAction,
	): void;
	/** How long the server may take. */
	answerWithin?: number;
};

export const ANSWER_WITHIN_MS = 30_000;
/** neod takes requests of 1 MiB; some of it is the wrapping. */
const MAX_REQUEST_BYTES = 1_000_000;

/** The lines a turn is about, as places among the blocks of the page. */
export type TurnTarget = { first: number; last: number };

/** The parts of the Yjs undo list that are used here (slate-yjs hangs it on the editor). */
type UndoList = {
	undo(): unknown;
	redo(): unknown;
	stopCapturing(): void;
	undoStack: unknown[];
	redoStack: unknown[];
};
type YEditor = PlateEditor & {
	undoManager?: UndoList;
	flushLocalChanges?: () => void;
};

const blocksOf = (editor: PlateEditor) =>
	editor.children as unknown as ListBlock[];

const flush = (editor: PlateEditor) =>
	(editor as YEditor).flushLocalChanges?.();

/** What the block menu or the cursor is about: the selected blocks, else the lines of the text selection. */
export function turnTarget(
	editor: PlateEditor,
	selected: readonly Path[],
): TurnTarget | null {
	if (selected.length > 0) {
		const at = selected.map((path) => path[0] as number);
		return { first: Math.min(...at), last: Math.max(...at) };
	}
	const { selection } = editor;
	if (!selection) return null;
	const [start, end] = editor.api.edges(selection) ?? [];
	if (!start || !end) return null;
	const first = start.path[0] as number;
	let last = end.path[0] as number;
	// a selection to the very start of the next line does not take that line
	if (last > first && end.offset === 0) last -= 1;
	return { first, last };
}

/** What would be taken now. */
export function listAt(
	editor: PlateEditor,
	{ first, last }: TurnTarget,
	noteTitle: string,
) {
	return collectCheckList(blocksOf(editor), {
		first,
		last,
		selected: last !== first,
		noteTitle,
	});
}

/** The same words for the same blocks: after an undo their fields come back in another order. */
const written = (value: unknown) =>
	JSON.stringify(value, (_, part) =>
		part && typeof part === "object" && !Array.isArray(part)
			? Object.fromEntries(
					Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)),
				)
			: part,
	);

const linesOf = (editor: PlateEditor, list: CheckList) =>
	written(blocksOf(editor).slice(list.from, list.to));

/** Requests without a used answer, by the list they were made from: the same list asks with the same id again. */
const unanswered = new Map<string, NotesDbFromListInput>();

const commandId = () =>
	`turn-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("")}`;

class NoAnswer extends Error {}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new NoAnswer()), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

const AGAIN = "Try again: it will not make a second list.";

function failure(error: unknown): string {
	const data = (error as { data?: unknown } | null)?.data;
	// what neod itself said; anything else did not come from it
	return data
		? `${(error as Error).message} Nothing on this page was changed.`
		: `No answer from neod. Nothing on this page was changed. ${AGAIN}`;
}

// --- undo and redo ----------------------------------------------------------------------------------------------------

type Turn = {
	databaseId: string;
	title: string;
	stamp: string;
	/** The lines as they were, their number and the first of them: to find them again after an undo. */
	lines: string;
	count: number;
	firstLine: string;
	/** The entry of the redo list that does the turn again. */
	redoItem?: unknown;
	trashed: boolean;
	/** Calls of the server, one after the other. */
	chain: Promise<void>;
};

const turns = new WeakMap<PlateEditor, { list: Turn[]; deps: TurnDeps }>();

const hasBlock = (editor: PlateEditor, databaseId: string) =>
	(editor.children as TElement[]).some(
		(node) => node.type === DATABASE_BLOCK && node.databaseId === databaseId,
	);

/** Whether the lines of a turn are in the page as they were. */
function linesAreThere(editor: PlateEditor, turn: Turn) {
	const blocks = blocksOf(editor);
	const at = blocks.findIndex((b) => written(b) === turn.firstLine);
	return at >= 0 && written(blocks.slice(at, at + turn.count)) === turn.lines;
}

function undone(deps: TurnDeps, turn: Turn) {
	turn.chain = turn.chain.then(async () => {
		try {
			const { trashed } = await deps.api.discardList({
				id: turn.databaseId,
				stamp: turn.stamp,
			});
			turn.trashed = trashed;
			if (!trashed)
				deps.notify(
					`The list is back. The to-do list “${turn.title}” was changed since, so it was kept.`,
					"info",
				);
		} catch {
			deps.notify(
				`The list is back. The to-do list “${turn.title}” could not be moved to the trash: delete it in the list of notes.`,
				"error",
			);
		}
	});
}

function redone(deps: TurnDeps, turn: Turn) {
	turn.chain = turn.chain.then(async () => {
		if (!turn.trashed) return;
		try {
			turn.stamp = (await deps.api.returnList({ id: turn.databaseId })).stamp;
			turn.trashed = false;
		} catch {
			deps.notify(
				`The to-do list “${turn.title}” could not be taken out of the trash: restore it there.`,
				"error",
			);
		}
	});
}

/** Watches the undo list of the editor, once. */
function watch(editor: PlateEditor, undoList: UndoList, deps: TurnDeps) {
	const known = turns.get(editor);
	if (known) {
		known.deps = deps;
		return known;
	}
	const watched = { list: [] as Turn[], deps };
	turns.set(editor, watched);
	const undo = undoList.undo.bind(undoList);
	const redo = undoList.redo.bind(undoList);
	const present = () =>
		watched.list.filter((turn) => hasBlock(editor, turn.databaseId));

	undoList.undo = () => {
		const before = present();
		const result = undo();
		for (const turn of before)
			if (!hasBlock(editor, turn.databaseId)) {
				turn.redoItem = undoList.redoStack.at(-1);
				undone(watched.deps, turn);
			}
		return result;
	};
	undoList.redo = () => {
		// Doing a turn again deletes its lines: not when something is in them that its database does not have. Yjs can
		// reach it past other steps in one call, so it is taken off the list before anything is done again.
		for (const turn of watched.list) {
			const at = undoList.redoStack.indexOf(turn.redoItem);
			if (at < 0 || hasBlock(editor, turn.databaseId)) continue;
			if (linesAreThere(editor, turn)) continue;
			// with it, what would only be done again after it
			undoList.redoStack.splice(0, at + 1);
			watched.deps.notify(
				"The list was changed since, so it was not turned into a to-do list again.",
				"info",
			);
		}
		const gone = watched.list.filter(
			(turn) => !hasBlock(editor, turn.databaseId),
		);
		const result = redo();
		for (const turn of gone)
			if (hasBlock(editor, turn.databaseId)) redone(watched.deps, turn);
		return result;
	};
	return watched;
}

// --- the turn ---------------------------------------------------------------------------------------------------------

const running = new WeakSet<PlateEditor>();

export async function turnIntoTodo(
	editor: PlateEditor,
	target: TurnTarget,
	deps: TurnDeps,
): Promise<void> {
	if (running.has(editor)) return;
	running.add(editor);
	try {
		await turn(editor, target, deps);
	} finally {
		running.delete(editor);
	}
}

async function turn(editor: PlateEditor, target: TurnTarget, deps: TurnDeps) {
	const { api, notify } = deps;
	const ms = deps.answerWithin ?? ANSWER_WITHIN_MS;
	const undoList = (editor as YEditor).undoManager;
	if (!undoList) return;

	// The places of the two lines, followed through whatever arrives from other devices.
	const refs: PathRef[] = [target.first, target.last].map((at) =>
		editor.api.pathRef([at]),
	);
	const now = (): TurnTarget | null => {
		const [first, last] = refs.map((ref) => ref.current?.[0]);
		return first === undefined || last === undefined ? null : { first, last };
	};
	try {
		flush(editor);
		if ((await deps.catchUp()) !== "ok") {
			notify(
				"There is no connection to neod, so nothing was changed. Try again when this page is online.",
				"error",
			);
			return;
		}
		const where = now();
		const list = where && listAt(editor, where, deps.noteTitle);
		if (!list) {
			notify("That list is not there any more.", "info");
			return;
		}
		if ("refused" in list) {
			notify(list.refused, "info");
			return;
		}
		const sent = linesOf(editor, list);
		const lines = JSON.parse(sent) as ListBlock[];

		const key = `${deps.noteId}:${lines[0]?.id ?? list.items[0]?.title}`;
		const request = {
			parentId: null,
			source: deps.noteId,
			title: list.title,
			items: list.items,
		};
		if (
			new TextEncoder().encode(JSON.stringify(request)).length >
			MAX_REQUEST_BYTES
		) {
			notify(
				"This list is too large to turn in one go. Select fewer lines and do it in parts.",
				"info",
			);
			return;
		}
		let input: NotesDbFromListInput = { ...request, commandId: commandId() };
		let answer: NotesDbFromListResult;
		try {
			const before = unanswered.get(key);
			if (before) {
				const { commandId: id, ...had } = before;
				if (JSON.stringify(had) === JSON.stringify(request)) input = before;
				else {
					// The list changed since a try without an answer: what that one made goes first.
					const old = await within(api.fromList(before), ms);
					await within(api.discardList(old), ms);
				}
			}
			unanswered.set(key, input);
			answer = await within(api.fromList(input), ms);
		} catch (error) {
			// neod refused: it made nothing, so there is nothing to ask for again
			if ((error as { data?: unknown }).data) unanswered.delete(key);
			notify(failure(error), "error");
			return;
		}

		const caught = await deps.catchUp();
		if (caught === "offline") {
			notify(
				`The connection was lost, so nothing on this page was changed. ${AGAIN}`,
				"error",
			);
			return;
		}
		unanswered.delete(key);
		const discard = async () => {
			try {
				const { trashed } = await within(api.discardList(answer), ms);
				return trashed
					? "The new to-do list went into the trash."
					: `The new to-do list “${list.title}” was already changed, so it was kept.`;
			} catch {
				return `The new to-do list “${list.title}” could not be moved to the trash: delete it in the list of notes.`;
			}
		};
		if (caught === "left") {
			notify(
				`The page was closed before the to-do list was ready, so it was not changed. ${await discard()}`,
				"info",
			);
			return;
		}
		flush(editor);
		const after = now();
		const still = after && listAt(editor, after, deps.noteTitle);
		if (!still || "refused" in still || linesOf(editor, still) !== sent) {
			notify(
				`The list was changed meanwhile, so nothing was replaced. ${await discard()}`,
				"info",
				{
					label: "Try again",
					onClick: () => {
						const to = now() ?? target;
						void turnIntoTodo(editor, to, deps);
					},
				},
			);
			return;
		}

		const watched = watch(editor, undoList, deps);
		// Its own step of the undo: nothing typed just before or after goes with it.
		undoList.stopCapturing();
		replace(editor, still, answer);
		flush(editor);
		undoList.stopCapturing();
		const item = undoList.undoStack.at(-1);
		watched.list.push({
			databaseId: answer.id,
			title: list.title,
			stamp: answer.stamp,
			lines: sent,
			count: lines.length,
			firstLine: written(lines[0]),
			trashed: false,
			chain: Promise.resolve(),
		});
		notify(`Made the to-do list “${list.title}”`, "success", {
			label: "Undo",
			onClick: () => {
				// what was typed a moment ago is a step of its own by now
				flush(editor);
				if (undoList.undoStack.at(-1) === item) editor.undo();
				else
					notify(
						"Something was changed since. Use Undo (Ctrl+Z) until the list is back.",
						"info",
					);
			},
		});
	} finally {
		for (const ref of refs) ref.unref();
	}
}

/** The block takes the place of the lines. */
function replace(
	editor: PlateEditor,
	list: CheckList,
	made: NotesDbFromListResult,
) {
	editor.tf.withoutNormalizing(() => {
		editor.tf.insertNodes(
			{
				type: DATABASE_BLOCK,
				neoVoid: true,
				databaseId: made.id,
				viewId: made.viewId,
				...(list.indent > 0 ? { indent: list.indent } : {}),
				children: [{ text: "" }],
			},
			{ at: [list.from] },
		);
		for (let n = list.from; n < list.to; n++)
			editor.tf.removeNodes({ at: [list.from + 1] });
		if (!editor.api.node([list.from + 1]))
			editor.tf.insertNodes(editor.api.create.block({ type: "p" }), {
				at: [list.from + 1],
			});
	});
	const start = editor.api.start([list.from + 1]);
	if (start) editor.tf.select(start);
}
