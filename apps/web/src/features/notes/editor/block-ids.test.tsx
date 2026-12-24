// Every block of a page has its own id, in the editor and in the stored document, with the real live editor over a Yjs
// document (`NoteEditor`, a fake socket to a server that keeps its own document) and a second device next to it.
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { act, render, waitFor } from "@testing-library/react";
import type { TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { Backoff, CollabState } from "./collab";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const BACKOFF: Backoff = { initialMs: 20, maxMs: 40, jitter: 0 };
const WAIT = { timeout: 8000 };
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
	installEditorDom();
});

type Device = {
	editor: PlateEditor;
	root: HTMLElement;
	state: () => CollabState | undefined;
	close: () => void;
};

async function open(server: FakeNotesServer): Promise<Device> {
	let editor: PlateEditor | undefined;
	const states: CollabState[] = [];
	const view = render(
		<NoteEditor
			backoff={BACKOFF}
			createSocket={server.createSocket}
			noteId="abcdefghij12"
			onReady={(made) => {
				editor = made;
			}}
			onState={(s) => states.push(s)}
		/>,
	);
	await waitFor(() => {
		expect(editor).toBeDefined();
		expect(states.at(-1)).toBe("synced");
		expect(view.container.querySelector("[data-block-id]")).not.toBeNull();
	}, WAIT);
	return {
		editor: editor as PlateEditor,
		root: view.container,
		state: () => states.at(-1),
		close: view.unmount,
	};
}

type Json = Record<string, unknown>;

/** The stored page: what a device that opens it now reads (slate-yjs keeps an element as a Y.XmlText). */
function stored(text: Y.XmlText): Json[] {
	return (
		text.toDelta() as { insert: unknown; attributes?: Json }[]
	).flatMap<Json>((part) =>
		part.insert instanceof Y.XmlText
			? [{ ...part.insert.getAttributes(), children: stored(part.insert) }]
			: [{ ...part.attributes, text: part.insert }],
	);
}

const storedPage = (server: FakeNotesServer) =>
	stored(server.doc.get("content", Y.XmlText));

/**
 * The editor's or the stored page without empty text nodes (yjs keeps none) and without `_id`, which `NodeId` leaves on a
 * node in memory when that node is inserted again.
 */
function plain(nodes: unknown[]): Json[] {
	return (nodes as Json[]).flatMap<Json>((node) => {
		if (typeof node.text === "string") return node.text === "" ? [] : [node];
		const { _id, ...rest } = node;
		return [{ ...rest, children: plain(node.children as unknown[]) }];
	});
}

function ids(nodes: Json[]): unknown[] {
	return nodes.flatMap((node) =>
		typeof node.text === "string"
			? []
			: [node.id, ...ids(node.children as Json[])],
	);
}

function texts(nodes: Json[]): string {
	return nodes
		.map((node) =>
			typeof node.text === "string"
				? node.text
				: `[${texts(node.children as Json[])}]`,
		)
		.join("");
}

/** Waits until the stored page is what the editor shows, then checks that every block has an id of its own. */
async function expectSame(server: FakeNotesServer, ...devices: Device[]) {
	await waitFor(() => {
		for (const device of devices)
			expect(plain(storedPage(server))).toEqual(plain(device.editor.children));
	}, WAIT);
	const all = ids(storedPage(server));
	expect(all).not.toContain(undefined);
	expect(new Set(all).size).toBe(all.length);
}

/** Lets slate hand its changes to yjs and React draw them. */
const change = async (run: () => void) => {
	await act(async () => {
		run();
		await Promise.resolve();
	});
};

const p = (text: string, props: Json = {}) => ({
	type: "p",
	...props,
	children: [{ text }],
});

/** Undo joins what follows within half a second into one step: wait that out. */
const newStep = () => new Promise((resolve) => setTimeout(resolve, 600));

/** Puts a page into the server's document before anybody opens it. */
function seed(server: FakeNotesServer, value: Json[]) {
	const element = (node: Json): Y.XmlText => {
		const out = new Y.XmlText();
		const { children, ...props } = node;
		for (const [key, v] of Object.entries(props))
			out.setAttribute(key, v as string);
		let at = 0;
		for (const child of children as Json[]) {
			if (typeof child.text === "string") {
				const { text, ...marks } = child;
				out.insert(at, text as string, marks);
				at += (text as string).length;
			} else {
				out.insertEmbed(at, element(child));
				at += 1;
			}
		}
		return out;
	};
	const root = server.doc.get("content", Y.XmlText);
	server.doc.transact(() => {
		value.forEach((node, index) => {
			root.insertEmbed(index, element(node));
		});
	});
}

const end = (editor: PlateEditor, at: number[]) => {
	editor.tf.select(editor.api.end(at) as never);
};

async function typed(server: FakeNotesServer): Promise<Device> {
	const a = await open(server);
	await change(() => {
		end(a.editor, [0]);
		a.editor.tf.insertText("one");
	});
	await change(() => {
		a.editor.tf.insertBreak();
		a.editor.tf.insertText("two");
	});
	await change(() => {
		a.editor.tf.insertBreak();
		a.editor.tf.insertText("three");
	});
	return a;
}

describe("new blocks have the same id in the editor and in the stored page", () => {
	it("an empty page and its first character", async () => {
		const server = new FakeNotesServer();
		const a = await open(server);
		await expectSame(server, a);
		const first = a.editor.children[0]?.id;
		await change(() => {
			end(a.editor, [0]);
			a.editor.tf.insertText("x");
		});
		await expectSame(server, a);
		expect(a.editor.children).toHaveLength(1);
		expect(a.editor.children[0]?.id).toBe(first);
		a.close();
	});

	it("two devices that open an empty page together get one first line", async () => {
		const server = new FakeNotesServer();
		const [a, b] = await Promise.all([open(server), open(server)]);
		await expectSame(server, a, b);
		expect(storedPage(server)).toHaveLength(1);
		a.close();
		b.close();
	});

	it("Enter at the end, in the middle and at the start of a line", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		await expectSame(server, a);
		await change(() => {
			a.editor.tf.select({ path: [1, 0], offset: 1 });
			a.editor.tf.insertBreak();
		});
		await change(() => {
			a.editor.tf.select({ path: [0, 0], offset: 0 });
			a.editor.tf.insertBreak();
		});
		await change(() => {
			end(a.editor, [a.editor.children.length - 1]);
			a.editor.tf.insertBreak();
		});
		await expectSame(server, a);
		a.close();
	});

	it("a paste of several lines and of copied blocks", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		await change(() => {
			end(a.editor, [2]);
			a.editor.tf.insertBreak();
			a.editor.tf.insertData({
				types: ["text/plain"],
				files: [],
				getData: (type: string) =>
					type === "text/plain" ? "alpha\nbeta\ngamma" : "",
			} as unknown as DataTransfer);
		});
		await change(() => {
			end(a.editor, [a.editor.children.length - 1]);
			a.editor.tf.insertFragment(
				structuredClone(a.editor.children.slice(0, 3)) as TElement[],
			);
		});
		await expectSame(server, a);
		a.close();
	});

	it("splitting a list item", async () => {
		const server = new FakeNotesServer();
		seed(server, [
			p("shopping", { id: "list", indent: 1, listStyleType: "disc" }),
		]);
		const a = await open(server);
		await change(() => {
			a.editor.tf.select({ path: [0, 0], offset: 4 });
			a.editor.tf.insertBreak();
		});
		await expectSame(server, a);
		expect(storedPage(server).map((n) => n.listStyleType)).toEqual([
			"disc",
			"disc",
		]);
		a.close();
	});

	it("a new table, row and column, and lines in columns and toggles", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		await change(() => {
			a.editor.tf.insertNodes(
				{
					type: "column_group",
					children: [
						{ type: "column", width: "50%", children: [p("left")] },
						{ type: "column", width: "50%", children: [p("right")] },
					],
				} as TElement,
				{ at: [3] },
			);
			a.editor.tf.insertNodes(
				[
					{ type: "toggle", children: [{ text: "toggle" }] },
					p("inside", { indent: 1 }),
				] as TElement[],
				{ at: [4] },
			);
		});
		await change(() => {
			end(a.editor, [3, 0, 0]);
			a.editor.tf.insertBreak();
			end(a.editor, [4]);
			a.editor.tf.insertBreak();
		});
		await change(() => {
			end(a.editor, [a.editor.children.length - 1]);
			// biome-ignore lint/suspicious/noExplicitAny: the table's transforms are not on the base editor's type
			const insert = (a.editor.tf as any).insert;
			insert.table({ rowCount: 2, colCount: 2 }, { select: true });
		});
		await change(() => {
			// biome-ignore lint/suspicious/noExplicitAny: as above
			const insert = (a.editor.tf as any).insert;
			insert.tableRow();
			insert.tableColumn();
		});
		await expectSame(server, a);
		a.close();
	});

	it("duplicating blocks", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		await change(() => {
			const api = a.editor.getApi(BlockSelectionPlugin).blockSelection;
			api.add([
				a.editor.children[0]?.id as string,
				a.editor.children[1]?.id as string,
			]);
			a.editor.getTransforms(BlockSelectionPlugin).blockSelection.duplicate();
		});
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][two][one][two][three]");
		a.close();
	});

	it("undo and redo", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		await expectSame(server, a);
		const before = storedPage(server);
		await newStep();
		await change(() => {
			a.editor.tf.removeNodes({ at: [1] });
		});
		await change(() => a.editor.undo());
		await expectSame(server, a);
		expect(ids(storedPage(server))).toEqual(ids(before));
		await change(() => a.editor.redo());
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][three]");
		a.close();
	});
});

describe("two devices", () => {
	it("undo only takes back one's own steps, and typing at once keeps both", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		const b = await open(server);
		await expectSame(server, a, b);
		await newStep();
		await change(() => {
			end(a.editor, [0]);
			a.editor.tf.insertBreak();
			a.editor.tf.insertText("from A");
		});
		await change(() => {
			end(b.editor, [b.editor.children.length - 1]);
			b.editor.tf.insertBreak();
			b.editor.tf.insertText("from B");
		});
		await expectSame(server, a, b);
		await change(() => a.editor.undo());
		await expectSame(server, a, b);
		expect(texts(storedPage(server))).toBe("[one][two][three][from B]");
		a.close();
		b.close();
	});

	it("a block moved by the other device keeps its id here", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		const b = await open(server);
		await expectSame(server, a, b);
		const moved = a.editor.children[2]?.id;
		await change(() => {
			a.editor.tf.moveNodes({ at: [2], to: [0] });
		});
		await expectSame(server, a, b);
		expect(b.editor.children[0]?.id).toBe(moved);
		a.close();
		b.close();
	});

	it("sees the other device's cursor", async () => {
		const server = new FakeNotesServer();
		const a = await typed(server);
		const b = await open(server);
		await change(() => {
			end(a.editor, [1]);
		});
		await waitFor(() => {
			const others = Array.from(server.awareness.getStates().values());
			expect(others.some((s) => s.selection)).toBe(true);
		}, WAIT);
		a.close();
		b.close();
	});
});
