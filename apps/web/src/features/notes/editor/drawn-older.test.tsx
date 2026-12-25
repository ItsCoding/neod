// Going back: an editor that has none of the drawn plugins (that of the release before, which leaves alone what carries
// `neoInline` or `neoVoid`) opens a page with every drawn thing, types beside it, and nothing is lost.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { act, render, waitFor } from "@testing-library/react";
import { createPlatePlugin, type PlateEditor } from "platejs/react";
import { beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	asStored,
	DRAWN_PAGE,
	fill,
	type Node,
	readYjs,
} from "./drawn-fixture";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";
import { FakeNotesServer } from "./test-socket";

const captured: { editors: PlateEditor[] } = { editors: [] };

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "olderCapture",
		useHooks: ({ editor }) => {
			const seen = editor as unknown as PlateEditor;
			if (!captured.editors.includes(seen)) captured.editors.push(seen);
		},
	});
	const drawn = [
		"equation",
		"inline_equation",
		"tabs",
		"tab",
		"tab_title",
		"drawnShortcuts",
	];
	return {
		NotesEditorKit: [
			...actual.NotesEditorKit.filter((plugin) => !drawn.includes(plugin.key)),
			Capture,
		],
	};
});

const settle = () => act(() => new Promise((done) => setTimeout(done, 150)));

async function device(server: FakeNotesServer) {
	const before = captured.editors.length;
	render(
		<NoteEditor createSocket={server.createSocket} noteId="fixturenote1" />,
	);
	await waitFor(() =>
		expect(captured.editors[before]?.children.length).toBeTruthy(),
	);
	await settle();
	return captured.editors[before] as PlateEditor;
}

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

beforeEach(() => installEditorDom());

it("an older editor keeps every drawn thing through typing beside it", async () => {
	const server = new FakeNotesServer();
	const shared = server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	fill(shared, DRAWN_PAGE);
	const stored = () => asStored(readYjs(shared));
	const before = stored();
	let sent = 0;
	server.doc.on("update", () => sent++);
	const first = await device(server);
	const second = await device(server);
	expect(sent).toBe(0);
	expect(
		withoutOwnIds(asStored(copy(first.children) as Node[]), before),
	).toEqual(before);

	// Typing at the start of every text that is not inside an element without editable text.
	const words = [
		" before",
		" after",
		"a note box",
		"a warning box",
		"a callout of today",
		"second tab",
		"column tab",
		"a box in a tab",
		"A[neo-host]",
		"a fold-out ",
		"item ",
		"end",
	];
	let typed = 0;
	for (const [i, word] of words.entries()) {
		const who = i % 2 ? second : first;
		const found = [
			...who.api.nodes<{ text: string }>({
				at: [],
				match: (n) => !!(n as Node).text?.includes(word),
			}),
		];
		expect(found.length).toBeGreaterThan(0);
		for (const [, path] of found) {
			await act(async () => {
				who.tf.insertText("+", { at: { path, offset: 0 } });
			});
			typed++;
		}
	}
	await settle();
	const after = stored();
	expect(JSON.stringify(after).match(/\+/g)).toHaveLength(typed);
	// nothing else is different
	expect(JSON.parse(JSON.stringify(after).replaceAll("+", ""))).toEqual(before);
	for (const editor of [first, second])
		expect(
			withoutOwnIds(asStored(copy(editor.children) as Node[]), after),
		).toEqual(after);
}, 60_000);
