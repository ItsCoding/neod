// Step 1 of 2 of making the frozen fixture `apps/server/src/notes/fixtures/notes-today.json` (the pages as neod wrote them
// before page versions; see `today-fixture.ts` there). Skipped unless asked for. The real live editor (`NoteEditor`, the
// real kit, slate-yjs, the neo provider) writes a few pages against the fake socket server, and every Yjs update the server
// gets is written to a file that step 2 (`today-fixture-make.test.ts` in the server) stores through the real server.
//
// The fixture is FROZEN: it stands for what people have on disk. Do not make it again to make a failing test pass.
//
//   NEO_RECORD_NOTES_FIXTURE=/tmp/recorded.json pnpm --filter @neo/web test today-fixture-record

import { writeFileSync } from "node:fs";
import { upsertLink } from "@platejs/link";
import { TablePlugin } from "@platejs/table/react";
import { act, render, waitFor } from "@testing-library/react";
import { KEYS } from "platejs";
import { createPlatePlugin, type PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const target = process.env.NEO_RECORD_NOTES_FIXTURE;
const captured: { editor?: PlateEditor } = {};

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "fixtureCapture",
		useHooks: ({ editor }) => {
			captured.editor = editor as unknown as PlateEditor;
		},
	});
	return { NotesEditorKit: [...actual.NotesEditorKit, Capture] };
});

const IMAGE_ID = "fixturefile1";
const FILE_ID = "fixturefile2";

type Node = Record<string, unknown>;
const t = (text: string, marks: Node = {}): Node => ({ text, ...marks });
const p = (text: string, more: Node = {}): Node => ({
	type: "p",
	children: [t(text)],
	...more,
});
const block = (type: string, text: string, more: Node = {}): Node => ({
	type,
	children: [t(text)],
	...more,
});
const voidBlock = (type: string, more: Node = {}): Node => ({
	type,
	children: [t("")],
	...more,
});

/** Inserts before the empty paragraph the editor keeps at the end, one editor change (and so one update) each. */
async function add(editor: PlateEditor, ...nodes: Node[]) {
	for (const node of nodes) {
		await act(async () => {
			editor.tf.insertNodes(node as never, {
				at: [editor.children.length - 1],
			});
		});
	}
}

const run = async (change: () => void) => {
	await act(async () => change());
};

async function everyBlock(editor: PlateEditor) {
	for (let level = 1; level <= 6; level += 1)
		await add(editor, block(`h${level}`, `Heading ${level}`));

	await add(editor, p("Plain paragraph with "));
	const marks = [
		"bold",
		"italic",
		"underline",
		"code",
		"strikethrough",
		"subscript",
		"superscript",
		"highlight",
		"kbd",
	];
	await add(editor, {
		type: "p",
		children: [
			...marks.flatMap((mark) => [t(mark, { [mark]: true }), t(" ")]),
			t("all of three", { bold: true, italic: true, underline: true }),
		],
	});

	// a link made by the link plugin itself, inside a paragraph
	await add(editor, p("See the page: "));
	await run(() => {
		const at = [editor.children.length - 2, 0];
		editor.tf.select(editor.api.end(at) as never);
		upsertLink(editor, {
			url: "https://example.com/garden",
			text: "example link",
			target: "_blank",
		});
	});

	await add(editor, {
		type: "blockquote",
		children: [p("A quoted line"), p("A second quoted line")],
	});
	await add(editor, voidBlock("hr"));
	await add(editor, {
		type: "code_block",
		lang: "typescript",
		children: [
			block("code_line", "const seeds = 12;"),
			block("code_line", "\tconsole.log(seeds);"),
		],
	});

	// a table from the table plugin, then filled, resized and a cell coloured
	await run(() => {
		editor
			.getTransforms(TablePlugin)
			.insert.table(
				{ rowCount: 3, colCount: 3, header: true },
				{ at: [editor.children.length - 1] },
			);
	});
	const table = editor.children.length - 2;
	const cells = ["Bed", "Crop", "Sown", "A", "Beans", "May", "B", "Kale", ""];
	for (const [i, text] of cells.entries()) {
		if (text === "") continue;
		await run(() => {
			editor.tf.insertText(text, {
				at: editor.api.start([table, Math.floor(i / 3), i % 3]) as never,
			});
		});
	}
	await run(() => {
		editor.tf.setNodes({ colSizes: [120, 200, 0] } as never, { at: [table] });
		editor.tf.setNodes({ background: "#fde68a" } as never, {
			at: [table, 1, 1],
		});
	});
	await add(editor, {
		type: "table",
		children: [
			{
				type: "tr",
				children: [{ type: "td", colSpan: 2, children: [p("Across two")] }],
			},
			{
				type: "tr",
				children: [
					{ type: "td", children: [p("left")] },
					{ type: "td", children: [p("right")] },
				],
			},
		],
	});

	await add(
		editor,
		block("toggle", "A toggle with two lines under it"),
		p("Hidden line one", { indent: 1 }),
		p("Hidden line two", { indent: 1 }),
		p("An indented paragraph", { indent: 2 }),
		p("Bullet", { indent: 1, listStyleType: "disc" }),
		p("Nested bullet", { indent: 2, listStyleType: "disc" }),
		p("Fifth step", { indent: 1, listStyleType: "decimal", listStart: 5 }),
		p("Sixth step", { indent: 1, listStyleType: "decimal", listStart: 6 }),
		p("Done task", { indent: 1, listStyleType: "todo", checked: true }),
		p("Open task", { indent: 1, listStyleType: "todo", checked: false }),
		block("h2", "A heading that is a list item", {
			indent: 1,
			listStyleType: "disc",
		}),
	);

	await add(editor, {
		type: "callout",
		icon: "💡",
		variant: "info",
		backgroundColor: "#dbeafe",
		children: [t("Water in the evening. "), t("Not at noon.", { bold: true })],
	});
	await add(editor, {
		type: "column_group",
		children: [
			{ type: "column", width: "40%", children: [p("Left column")] },
			{
				type: "column",
				width: "60%",
				children: [
					p("Right column"),
					p("with a bullet", { indent: 1, listStyleType: "disc" }),
				],
			},
		],
	});

	await add(
		editor,
		voidBlock(KEYS.img, {
			url: `/api/notes/files/${IMAGE_ID}`,
			width: 320,
			align: "left",
			isUpload: true,
			caption: [t("The beds in spring")],
		}),
		voidBlock(KEYS.mediaEmbed, {
			url: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
			provider: "youtube",
			id: "aaaaaaaaaaa",
		}),
		voidBlock(KEYS.file, {
			url: `/api/notes/files/${FILE_ID}`,
			name: "planting-plan.pdf",
			isUpload: true,
		}),
		voidBlock(KEYS.placeholder, { mediaType: "file" }),
	);
	// what a tab leaves behind that was closed while the slash menu was open
	await add(editor, {
		type: "p",
		children: [t("Unfinished command "), voidBlock("slash_input"), t("")],
	});
	await add(editor, p("Last line, typed and then changed."));
	await run(() => {
		const at = editor.api.end([editor.children.length - 2]) as never;
		editor.tf.select(at);
		editor.tf.deleteBackward("word");
		editor.tf.insertText("changed once more.");
	});
}

async function updatesOnly(editor: PlateEditor) {
	await add(
		editor,
		block("h2", "Shopping"),
		p("Twine", { indent: 1, listStyleType: "disc" }),
		p("Labels", { indent: 1, listStyleType: "disc" }),
		p("A line that is removed again"),
		p("Compost, two bags"),
	);
	await run(() => editor.tf.removeNodes({ at: [editor.children.length - 3] }));
	await run(() => {
		editor.tf.insertText(" and pots", {
			at: editor.api.end([editor.children.length - 2]) as never,
		});
	});
}

async function snapshotOnly(editor: PlateEditor) {
	await add(
		editor,
		block("h1", "Seed swap"),
		p("Bring the labelled envelopes."),
		{
			type: "table",
			children: [
				{
					type: "tr",
					children: [
						{ type: "th", children: [p("Seed")] },
						{ type: "th", children: [p("Count")] },
					],
				},
				{
					type: "tr",
					children: [
						{ type: "td", children: [p("Peas")] },
						{ type: "td", children: [p("30")] },
					],
				},
			],
		},
	);
}

async function trashed(editor: PlateEditor) {
	await add(editor, p("An old list nobody needs for now."), {
		type: "callout",
		children: [t("Kept in the trash")],
	});
}

async function record(write: (editor: PlateEditor) => Promise<void>) {
	const server = new FakeNotesServer();
	const updates: string[] = [];
	server.doc.on("update", (update: Uint8Array) => {
		updates.push(Buffer.from(update).toString("base64"));
	});
	captured.editor = undefined;
	const view = render(
		<NoteEditor createSocket={server.createSocket} noteId="fixturenote1" />,
	);
	await waitFor(() => expect(captured.editor?.children.length).toBeTruthy());
	const editor = captured.editor as unknown as PlateEditor;
	await write(editor);
	await act(async () => {});
	view.unmount();
	return updates;
}

describe.skipIf(!target)("recording the editor's updates", () => {
	beforeEach(() => installEditorDom());

	it("writes the pages with the real editor", async () => {
		const recorded = {
			blocks: await record(everyBlock),
			updatesOnly: await record(updatesOnly),
			snapshotOnly: await record(snapshotOnly),
			trashed: await record(trashed),
		};
		for (const updates of Object.values(recorded))
			expect(updates.length).toBeGreaterThan(1);
		writeFileSync(target as string, JSON.stringify(recorded));
	}, 60_000);
});
