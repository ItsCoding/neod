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

/** `ok`: in step with the server. `offline`: no answer from it. `left`: the page was closed. `gone`: it is in the trash. */
export type CaughtUp = "ok" | "offline" | "left" | "gone";

export type ToastAction = { label: string; onClick: () => void };

export type TurnDeps = {
	api: {
		fromList(input: NotesDbFromListInput): Promise<NotesDbFromListResult>;
		discardList(input: NotesDbDiscardListInput): Promise<{ trashed: boolean }>;
	};
	noteId: string;
	noteTitle: string;
	catchUp(): Promise<CaughtUp>;
	/** Whether the page was closed since: its editor then has nothing to undo any more. */
	left?(): boolean;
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
/** The lines it is about. `selected`: the items in them, not all of the list around them (else: more than one line). */
export type TurnTarget = { first: number; last: number; selected?: boolean };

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
	{ first, last, selected = last !== first }: TurnTarget,
	noteTitle: string,
) {
	return collectCheckList(blocksOf(editor), {
		first,
		last,
		selected,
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

const idsOf = (blocks: readonly ListBlock[]) =>
	blocks.flatMap((block) => (block.id ? [block.id] : []));

/**
 * Where the lines with these ids stand now; the lines that were `picked`, else any line of the `list` they were in. Line
 * numbers of before say nothing after another device has added or removed lines.
 */
function findLines(
	editor: PlateEditor,
	picked: readonly string[],
	list: readonly string[],
	selected: boolean,
): TurnTarget | null {
	const blocks = blocksOf(editor);
	for (const ids of [picked, list]) {
		const at = blocks.flatMap((b, i) =>
			b.id && ids.includes(b.id) ? [i] : [],
		);
		const [first] = at;
		const last = at.at(-1);
		if (first !== undefined && last !== undefined)
			return { first, last, selected };
	}
	return null;
}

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

const AGAIN = "Try again: it makes no second one unless that one was changed.";

function failure(error: unknown, title: string): string {
	const data = (error as { data?: unknown } | null)?.data;
	// a failed check of the request reads as a piece of program
	if (data && (error as Error).message.startsWith("["))
		return "neod did not accept this list. Nothing on this page was changed.";
	// what neod itself said; anything else did not come from it
	return data
		? `${(error as Error).message} Nothing on this page was changed.`
		: `No answer from neod. Nothing on this page was changed. A to-do list “${title}” may be in your notes already. ${AGAIN}`;
}

// --- undo and redo ----------------------------------------------------------------------------------------------------

type Turn = {
	databaseId: string;
	title: string;
	stamp: string;
	/** The entry of the undo list that is this turn. */
	step: unknown;
};

const turns = new WeakMap<PlateEditor, { list: Turn[]; deps: TurnDeps }>();

const hasBlock = (editor: PlateEditor, databaseId: string) =>
	(editor.children as TElement[]).some(
		(node) => node.type === DATABASE_BLOCK && node.databaseId === databaseId,
	);

/** After the undo of a turn: its database goes to the trash, unless the page still shows it or it was changed. */
async function undone(editor: PlateEditor, deps: TurnDeps, turn: Turn) {
	// another device moved the block: what the undo takes away is no longer the block that is there
	if (hasBlock(editor, turn.databaseId)) {
		deps.notify(
			`The list is back. The to-do list “${turn.title}” is still in the page, so it was kept.`,
			"info",
		);
		return;
	}
	try {
		const { trashed } = await deps.api.discardList({
			id: turn.databaseId,
			stamp: turn.stamp,
		});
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
	// A turn is never done again: redo would delete its lines with whatever another device has typed into them, which
	// this device may not even have heard of. So the undo of a turn takes its own entry off the redo list, and only that.
	undoList.undo = () => {
		const entries = undoList.redoStack.length;
		const result = undo();
		const turn = watched.list.find((t) => !undoList.undoStack.includes(t.step));
		if (turn) {
			watched.list.splice(watched.list.indexOf(turn), 1);
			// (an entry that had nothing left to undo is dropped by Yjs, which goes on to the one before)
			if (result === turn.step) {
				if (undoList.redoStack.length > entries) undoList.redoStack.pop();
				void undone(editor, watched.deps, turn);
			}
		}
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
		const picked = idsOf(blocksOf(editor).slice(target.first, target.last + 1));
		const selected = target.selected ?? target.last !== target.first;
		const ready = await deps.catchUp();
		if (ready !== "ok") {
			notify(
				ready === "gone"
					? "This page is in the trash, so nothing was changed."
					: "There is no connection to neod, so nothing was changed. Try again when this page is online.",
				"error",
			);
			return;
		}
		const where = now();
		const list =
			where && listAt(editor, { ...where, selected }, deps.noteTitle);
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
			notify(failure(error, list.title), "error");
			return;
		}

		const caught = await deps.catchUp();
		if (caught === "offline") {
			notify(
				`The connection was lost, so nothing on this page was changed. The to-do list “${list.title}” is in your notes already. ${AGAIN}`,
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
		if (caught === "left" || caught === "gone") {
			const why =
				caught === "gone"
					? "This page went to the trash while the to-do list was made"
					: "The page was closed before the to-do list was ready";
			notify(`${why}, so it was not changed. ${await discard()}`, "info");
			return;
		}
		flush(editor);
		const after = now();
		const still =
			after && listAt(editor, { ...after, selected }, deps.noteTitle);
		if (!still || "refused" in still || linesOf(editor, still) !== sent) {
			notify(
				`The list was changed meanwhile, so nothing was replaced. ${await discard()}`,
				"info",
				{
					label: "Try again",
					onClick: () => {
						const to = findLines(editor, picked, idsOf(lines), selected);
						if (to) void turnIntoTodo(editor, to, deps);
						else notify("That list is not there any more.", "info");
					},
				},
			);
			return;
		}

		const watched = watch(editor, undoList, deps);
		// Its own step of the undo: nothing typed just before or after goes with it.
		undoList.stopCapturing();
		lineBelow(editor, still, undoList);
		replace(editor, still, answer);
		flush(editor);
		undoList.stopCapturing();
		const step = undoList.undoStack.at(-1);
		watched.list.push({
			databaseId: answer.id,
			title: list.title,
			stamp: answer.stamp,
			step,
		});
		notify(`Made the to-do list “${list.title}”`, "success", {
			label: "Undo",
			onClick: () => {
				if (deps.left?.()) {
					notify(
						"The page was closed since, so this cannot be undone here. The lines are in its version history.",
						"info",
					);
					return;
				}
				// what was typed a moment ago is a step of its own by now
				flush(editor);
				if (undoList.undoStack.at(-1) === step) editor.undo();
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

/**
 * An empty line after the list, where the page ends with it. No undo takes it away: what somebody types into it, on any
 * device, would go with it.
 */
function lineBelow(editor: PlateEditor, list: CheckList, undoList: UndoList) {
	if (editor.api.node([list.to])) return;
	const steps = undoList.undoStack.length;
	editor.tf.insertNodes(editor.api.create.block({ type: "p" }), {
		at: [list.to],
	});
	flush(editor);
	if (undoList.undoStack.length > steps) undoList.undoStack.pop();
	undoList.stopCapturing();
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
	});
	const start = editor.api.start([list.from + 1]);
	if (start) editor.tf.select(start);
}
