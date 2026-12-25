// Finding an emoji by a word, and where in the text one is being asked for. The names (@emoji-mart/data, MIT) are a part
// of the app of their own, loaded when first used; the pictures are those of the device.
import { KEYS, type Point, type SlateEditor } from "platejs";
import { createPlatePlugin } from "platejs/react";

export type Emoji = { id: string; name: string; native: string };
type Entry = Emoji & { words: string[] };

type Data = {
	emojis: Record<
		string,
		{
			name: string;
			keywords?: string[];
			skins: { native: string }[];
		}
	>;
};

let all: Promise<Entry[]> | undefined;
const load = () => {
	all ??= import("@emoji-mart/data/sets/15/native.json")
		.then((module) =>
			Object.entries((module.default as unknown as Data).emojis).map(
				([id, emoji]) => ({
					id,
					name: emoji.name,
					native: emoji.skins[0]?.native ?? "",
					words: [
						...emoji.name.toLowerCase().split(/[\s-]+/),
						...(emoji.keywords ?? []),
					],
				}),
			),
		)
		.catch((error: unknown) => {
			all = undefined;
			throw error;
		});
	return all;
};

/** The emojis for `query`: by id, then by the start of a word, then anywhere in one. */
export async function searchEmoji(query: string, limit = 24): Promise<Emoji[]> {
	const wanted = query.toLowerCase();
	const rank = (e: Entry) => {
		if (e.id === wanted) return 0;
		if (e.id.startsWith(wanted)) return 1;
		if (e.words.some((w) => w.startsWith(wanted))) return 2;
		if (e.id.includes(wanted) || e.words.some((w) => w.includes(wanted)))
			return 3;
		return 4;
	};
	const list = await load();
	if (!wanted) return list.slice(0, limit);
	return list
		.map((e) => [rank(e), e] as const)
		.filter(([r]) => r < 4)
		.sort(([a], [b]) => a - b)
		.slice(0, limit)
		.map(([, e]) => e);
}

/** Where the ":" of the asking stands; `min` is how many letters it takes for the list to open. */
export type Asking = { at: Point; min: number };

const QUERY = /^:([a-z0-9_+-]*)$/i;

/** Whether an emoji may be asked for where the cursor is: not in code. */
function inProse(editor: SlateEditor) {
	return (
		!editor.api.some({ match: { type: editor.getType(KEYS.codeBlock) } }) &&
		!(editor.api.marks() as Record<string, unknown> | null)?.[KEYS.code]
	);
}

/** What stands after the ":" of `asking` up to the cursor, or null when that is no longer being typed. */
export function queryAt(editor: SlateEditor, asking: Asking): string | null {
	const { selection } = editor;
	if (!selection || !editor.api.isCollapsed()) return null;
	const { path, offset } = selection.anchor;
	if (path.join() !== asking.at.path.join() || offset <= asking.at.offset)
		return null;
	const leaf = editor.api.node<{ text: string }>(path)?.[0].text;
	const query = QUERY.exec(leaf?.slice(asking.at.offset, offset) ?? "")?.[1];
	return query === undefined || query.length < asking.min ? null : query;
}

/**
 * The asking that the typing before the cursor is: ":" and a letter and one more sign, or +1 or -1, at the start or after
 * a space. Not a time (":15").
 */
export function typedAsking(editor: SlateEditor): Asking | null {
	const { selection } = editor;
	if (!selection || !editor.api.isCollapsed() || !inProse(editor)) return null;
	const { path, offset } = selection.anchor;
	const leaf = editor.api.node<{ text: string }>(path)?.[0].text;
	const found = /(?:^|\s)(:(?:[a-z][a-z0-9_+-]+|[+-]1))$/i.exec(
		leaf?.slice(0, offset) ?? "",
	)?.[1];
	return found ? { at: { path, offset: offset - found.length }, min: 2 } : null;
}

export const EmojiPlugin = createPlatePlugin({
	key: "emojiSearch",
	options: {
		asking: null as Asking | null,
		/** The ":" whose list Escape closed: it stays closed. */
		closed: "",
	},
});

export const placeOf = ({ at }: Asking) => `${at.path.join()}:${at.offset}`;

/** Listeners of an editor that are told when the menu asked for an emoji. */
export const askers = new WeakMap<SlateEditor, (asking: Asking) => void>();

/** From a menu: a ":" is put at the cursor and the list is open at once. */
export function askForEmoji(editor: SlateEditor) {
	if (!editor.selection) return;
	editor.tf.insertText(":");
	const { path, offset } = editor.selection.anchor;
	askers.get(editor)?.({ at: { path, offset: offset - 1 }, min: 0 });
}
