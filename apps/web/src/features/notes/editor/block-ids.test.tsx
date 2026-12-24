// Every block of a page has its own id, in the editor and in the stored document, with the real live editor over a Yjs
// document (`NoteEditor`, a fake socket to a server that keeps its own document) and a second device next to it.
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { TogglePlugin } from "@platejs/toggle/react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { TElement } from "platejs";
import type { PlateEditor } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { repairBlockIds } from "./block-ids";
import type { Backoff, CollabState } from "./collab";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const BACKOFF: Backoff = { initialMs: 20, maxMs: 40, jitter: 0 };
const WAIT = { timeout: 8000 };
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
	installEditorDom();
	// (the selection area asks it whether there is a finger)
	vi.stubGlobal("matchMedia", () => ({
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
	}));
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
			onEditorReady={(made) => {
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

/** Waits until slate has handed everything on: what is going to be written has then reached the server. */
const quiet = async (device: Device) => {
	await act(async () => {});
	await waitFor(() => expect(device.editor.operations).toEqual([]), WAIT);
};

/**
 * The first line of a page that was empty is stored without an id (a fixed one would make a second line next to an
 * editor that writes none); the editor shows one of its own. Every other block has to be stored with its id.
 */
function asStored(shown: Json[], inStore: Json[]): Json[] {
	return shown.map((node, i) => {
		if (!inStore[i] || inStore[i].id !== undefined) return node;
		const { id, ...unnamed } = node;
		return unnamed;
	});
}

/** Waits until the stored page is what the editor shows, then checks that every block has an id of its own. */
async function expectSame(server: FakeNotesServer, ...devices: Device[]) {
	await waitFor(() => {
		for (const device of devices)
			expect(plain(storedPage(server))).toEqual(
				asStored(plain(device.editor.children), storedPage(server)),
			);
	}, WAIT);
	const page = storedPage(server);
	expect(ids(page).filter((id) => id === undefined).length).toBeLessThanOrEqual(
		1,
	);
	const all = ids(page).filter((id) => id !== undefined);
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

const state = (server: FakeNotesServer) =>
	Buffer.from(Y.encodeStateAsUpdate(server.doc)).toString("base64");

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

/** A page as the released version stored it: the lines after "one" share one id, inside a column too. */
const SHARED: Json[] = [
	p("one", { id: "a" }),
	p("two", { id: "x" }),
	p("three", { id: "x" }),
	p("four", { id: "x" }),
	{
		type: "column_group",
		id: "g",
		children: [
			{
				type: "column",
				id: "c",
				width: "50%",
				children: [p("in column", { id: "x" })],
			},
			{
				type: "column",
				id: "d",
				width: "50%",
				children: [p("beside", { id: "y" })],
			},
		],
	},
	p("last", { id: "z" }),
];
const ALL = "[one][two][three][four][[[in column]][[beside]]][last]";

const select = (device: Device, id: string) =>
	change(() => {
		device.editor.getApi(BlockSelectionPlugin).blockSelection.set(id);
	});

/** A key pressed in the page: its hotkeys listen only while it has the focus, which jsdom needs a tab index for. */
function press(device: Device, more: KeyboardEventInit & { which: number }) {
	const page = device.root.querySelector(
		'[contenteditable="true"]',
	) as HTMLElement;
	page.tabIndex = 0;
	page.focus();
	fireEvent.keyDown(page, { keyCode: more.which, ...more });
}

const pressEscape = (device: Device) =>
	press(device, { key: "Escape", code: "Escape", which: 27 });

const selectAll = (device: Device) =>
	press(device, { key: "a", code: "KeyA", which: 65, ctrlKey: true });

const string = (device: Device, index: number) =>
	device.root.querySelectorAll("[data-slate-string]")[index] as Element;

const handle = (device: Device, index: number) =>
	device.root.querySelectorAll('[aria-label="Drag to move the block"] svg')[
		index
	] as Element;

describe("a page whose blocks already share ids", () => {
	it("is not written to by opening it or by putting the cursor into it", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const before = state(server);
		const a = await open(server);
		await change(() => end(a.editor, [2]));
		await quiet(a);
		expect(state(server)).toBe(before);
		a.close();
		expect(state(server)).toBe(before);
	});

	it("nor is a page without ids, or one that ends with a heading", async () => {
		const server = new FakeNotesServer();
		seed(server, [
			p("no id"),
			p("two", { id: "b" }),
			{ type: "h2", id: "c", children: [{ text: "end" }] },
		]);
		const before = storedPage(server);
		const a = await open(server);
		await change(() => end(a.editor, [1]));
		await quiet(a);
		// the empty line under a closing heading is the editor's own doing, as before; nothing else is touched
		expect(storedPage(server).slice(0, 3)).toEqual(before);
		a.close();
	});

	const editable = (a: Device) =>
		a.root.querySelector('[contenteditable="true"]') as Element;
	const down = (target: Element, more: PointerEventInit = {}) =>
		fireEvent.pointerDown(target, { button: 0, buttons: 1, ...more });
	const move = (target: Element, more: PointerEventInit = {}) =>
		fireEvent.pointerMove(target, {
			buttons: 1,
			clientX: 3,
			clientY: 3,
			...more,
		});
	const release = (target: Element, more: PointerEventInit = {}) =>
		fireEvent.pointerUp(target, { button: 0, ...more });
	it.each([
		["the drag handle is pressed", (a: Device) => down(handle(a, 1))],
		[
			"the right button goes down on a block",
			(a: Device) =>
				down(a.root.querySelectorAll("[data-block-id]")[2] as Element, {
					button: 2,
					buttons: 2,
				}),
		],
		[
			"Escape selects a block",
			(a: Device) => {
				end(a.editor, [2]);
				pressEscape(a);
			},
		],
		[
			"everything is selected with Ctrl+A",
			(a: Device) => {
				a.editor.tf.select(a.editor.api.range([2]) as never);
				selectAll(a);
			},
		],
		[
			"a selection is drawn from the empty space",
			(a: Device) => {
				down(editable(a));
				move(editable(a));
			},
		],
	])("gets ids of their own when %s", async (_, gesture) => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await change(() => gesture(a));
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(ALL);
		// the first block with an id keeps it
		expect(storedPage(server)[1]?.id).toBe("x");
		a.close();
	});

	it.each([
		["pressing into the text", (a: Device) => down(string(a, 1))],
		[
			"the pointer passing over the gutter and the handle",
			(a: Device) => {
				fireEvent.pointerOver(handle(a, 1));
				fireEvent.pointerMove(handle(a, 1), { clientX: 2, clientY: 2 });
			},
		],
		[
			"a click on the empty space",
			(a: Device) => {
				down(editable(a));
				release(editable(a));
				move(editable(a), { buttons: 0 });
			},
		],
		[
			"a touch swipe over the empty space",
			(a: Device) => {
				down(editable(a), { pointerType: "touch" });
				move(editable(a), { pointerType: "touch" });
				release(editable(a), { pointerType: "touch" });
			},
		],
		[
			"a press right of a line's end that is dragged",
			(a: Device) => {
				const line = a.root.querySelectorAll("[data-block-id]")[1] as Element;
				down(line);
				move(line);
				release(line);
			},
		],
		[
			"Ctrl+A marking a line's text",
			(a: Device) => {
				end(a.editor, [2]);
				selectAll(a);
				expect(a.editor.api.isExpanded()).toBe(true);
			},
		],
		[
			"Escape with no cursor in the page",
			(a: Device) => {
				pressEscape(a);
			},
		],
	])("is not renumbered by %s", async (_, gesture) => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const before = state(server);
		const a = await open(server);
		await change(() => gesture(a));
		await quiet(a);
		expect(state(server)).toBe(before);
		a.close();
	});

	it("selects exactly the block whose menu is asked for, not the first with its id", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await change(() => {
			fireEvent.contextMenu(
				a.root.querySelectorAll("[data-block-id]")[2] as Element,
			);
		});
		await change(() =>
			a.editor.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes(),
		);
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(
			"[one][two][four][[[in column]][[beside]]][last]",
		);
		a.close();
	});

	it("does not take what was just typed into the repair's step", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await change(() => {
			end(a.editor, [0]);
			a.editor.tf.insertText("!");
			// before slate has handed the typed text on
			repairBlockIds(a.editor);
		});
		await expectSame(server, a);
		await change(() => a.editor.undo());
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(ALL);
		a.close();
	});

	it("does not take its own repair for a change from elsewhere", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		const shared = a.editor as unknown as {
			applyRemoteEvents: (...args: unknown[]) => void;
		};
		const apply = shared.applyRemoteEvents;
		const applied = vi.fn(apply);
		shared.applyRemoteEvents = applied;
		await change(() => {
			repairBlockIds(a.editor);
		});
		await expectSame(server, a);
		expect(applied).not.toHaveBeenCalled();
		a.close();
	});

	const TOGGLES = [
		{ type: "toggle", id: "t", children: [{ text: "first" }] },
		p("in the first", { id: "u", indent: 1 }),
		{ type: "toggle", id: "t", children: [{ text: "second" }] },
		p("in the second", { id: "v", indent: 1 }),
	];
	const openToggles = (a: Device) =>
		a.editor.children
			.filter((n) => n.type === "toggle")
			.map((n) =>
				(a.editor.getOption(TogglePlugin, "openIds") as Set<string>).has(
					n.id as string,
				),
			);

	it("keeps open toggles open, repaired here or by the other device", async () => {
		const server = new FakeNotesServer();
		seed(server, TOGGLES);
		const a = await open(server);
		const b = await open(server);
		for (const device of [a, b])
			await change(() =>
				device.editor.getApi(TogglePlugin).toggle.toggleIds(["t"], true),
			);
		await change(() => {
			repairBlockIds(a.editor);
		});
		await expectSame(server, a, b);
		expect(openToggles(a)).toEqual([true, true]);
		expect(openToggles(b)).toEqual([true, true]);
		a.close();
		b.close();
	});

	it("is never written to when it can only be read", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const before = state(server);
		const a = await open(server);
		act(() => server.dropAll(4401));
		await waitFor(() => expect(a.state()).toBe("signed-out"), WAIT);
		await change(() => {
			fireEvent.pointerDown(handle(a, 1) ?? a.root, { button: 0 });
			fireEvent.contextMenu(
				a.root.querySelectorAll("[data-block-id]")[2] as Element,
			);
		});
		await select(a, "x");
		expect(a.editor.children[2]?.id).toBe("x");
		expect(state(server)).toBe(before);
		a.close();
	});

	it("does not make the new ids a step of undo", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await change(() => {
			end(a.editor, [0]);
			a.editor.tf.insertText("!");
		});
		await newStep();
		await change(() => {
			fireEvent.pointerDown(string(a, 0), { button: 2 });
		});
		await expectSame(server, a);
		const renumbered = ids(storedPage(server));
		await change(() => a.editor.undo());
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(ALL);
		expect(ids(storedPage(server))).toEqual(renumbered);
		a.close();
	});

	it("two devices doing it at the same moment end with one page and no lost text", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		const b = await open(server);
		server.reachable = false;
		act(() => server.dropAll(1006));
		await change(() => {
			fireEvent.pointerDown(string(a, 0), { button: 2 });
			end(a.editor, [1]);
			a.editor.tf.insertText(" A");
		});
		await change(() => {
			fireEvent.pointerDown(string(b, 0), { button: 2 });
			end(b.editor, [3]);
			b.editor.tf.insertText(" B");
		});
		server.reachable = true;
		// the sockets made while the network was down never open; end them so that new ones are made
		act(() => server.dropAll(1006));
		await expectSame(server, a, b);
		expect(texts(storedPage(server))).toBe(
			"[one][two A][three][four B][[[in column]][[beside]]][last]",
		);
		a.close();
		b.close();
	});
});

describe("a finger", () => {
	const empty = (a: Device) =>
		a.root.querySelector('[contenteditable="true"]') as Element;
	const touch = (x: number, y: number) => ({
		touches: [{ clientX: x, clientY: y }],
		changedTouches: [{ clientX: x, clientY: y }],
	});

	it("draws no selection area: a swipe over empty space scrolls and writes nothing", async () => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await quiet(a);
		const before = state(server);
		// whether an area was drawn at any moment
		let drawn = 0;
		a.editor
			.getOptionsStore(BlockSelectionPlugin)
			.subscribe("isSelectionAreaVisible", (visible: unknown) => {
				if (visible) drawn += 1;
			});
		await change(() => {
			fireEvent.touchStart(empty(a), touch(300, 300));
			fireEvent.touchMove(empty(a), touch(300, 200));
			fireEvent.touchMove(empty(a), touch(10, 10));
			fireEvent.touchEnd(empty(a), touch(10, 10));
		});
		expect(drawn).toBe(0);
		await quiet(a);
		expect(state(server)).toBe(before);
		// the same with a mouse does draw one (so the above can fail)
		await change(() => {
			fireEvent.mouseDown(empty(a), { button: 0, clientX: 300, clientY: 300 });
			fireEvent.mouseMove(empty(a), { buttons: 1, clientX: 10, clientY: 10 });
			fireEvent.mouseUp(empty(a), { button: 0 });
		});
		expect(drawn).toBeGreaterThan(0);
		a.close();
	});
});

describe("a drag during which the other device changes the page", () => {
	const lines = [
		p("one", { id: "a" }),
		p("two", { id: "b" }),
		p("three", { id: "c" }),
		p("four", { id: "d" }),
	];
	/** The block of the page that shows this text, where a drop is aimed. */
	const shown = (a: Device, text: string) =>
		[...a.root.querySelectorAll("[data-slate-string]")].find(
			(el) => el.textContent === text,
		) as Element;

	const transfer = () => {
		const data = new Map<string, string>();
		return {
			dropEffect: "none",
			effectAllowed: "all",
			files: [],
			items: [],
			get types() {
				return [...data.keys()];
			},
			setData: (type: string, value: string) => data.set(type, value),
			getData: (type: string) => data.get(type) ?? "",
			setDragImage: () => {},
		};
	};

	/** Presses the handle of the block at `index` and starts to drag it; `drop` lets go below the block showing `text`. */
	async function drag(a: Device, index: number, pressed?: () => void) {
		const dataTransfer = transfer();
		const grip = handle(a, index);
		await change(() => {
			fireEvent.pointerDown(grip, { button: 0, buttons: 1 });
			fireEvent.mouseDown(grip, { button: 0 });
		});
		if (pressed) await change(pressed);
		await act(async () => {
			fireEvent.dragStart(grip, { dataTransfer });
			await new Promise((resolve) => setTimeout(resolve));
		});
		return async (text: string) => {
			// jsdom has no DragEvent: without a MouseEvent the pointer would have no place
			const at = (type: string) => {
				const event = new MouseEvent(type, {
					bubbles: true,
					cancelable: true,
					clientX: 1,
					clientY: 1,
				});
				Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
				return event;
			};
			await act(async () => {
				for (const type of ["dragenter", "dragover", "drop"])
					fireEvent(shown(a, text), at(type));
				fireEvent.dragEnd(grip.isConnected ? grip : a.root, { dataTransfer });
				await Promise.resolve();
			});
		};
	}

	const selection = (a: Device) =>
		a.editor.children
			.filter((n) =>
				a.editor
					.getOption(BlockSelectionPlugin, "selectedIds")
					?.has(n.id as string),
			)
			.map((n) => a.editor.api.string([a.editor.children.indexOf(n)]));

	const insert = (
		server: FakeNotesServer,
		at: number,
		text: string,
		id: string,
	) => {
		const block = new Y.XmlText();
		block.setAttribute("type", "p");
		block.setAttribute("id", id);
		block.insert(0, text);
		server.doc.get("content", Y.XmlText).insertEmbed(at, block);
	};
	const remove = (server: FakeNotesServer, at: number) =>
		server.doc.get("content", Y.XmlText).delete(at, 1);

	it("drops the dragged block", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		const drop = await drag(a, 1);
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][three][four][two]");
		a.close();
	});

	it("moves the block that was taken up, not one that arrived above it with its id", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		const drop = await drag(a, 1);
		await change(() => insert(server, 1, "new", "b"));
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][new][three][four][two]");
		expect(selection(a)).toEqual(["two"]);
		a.close();
	});

	it("moves all the selected blocks that were taken up", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		await change(() =>
			a.editor.getApi(BlockSelectionPlugin).blockSelection.set(["a", "b"]),
		);
		const drop = await drag(a, 1);
		await change(() => {
			insert(server, 0, "new", "a");
			insert(server, 2, "newer", "b");
		});
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(
			"[new][newer][three][four][one][two]",
		);
		expect(selection(a)).toEqual(["one", "two"]);
		a.close();
	});

	it("takes up all the pressed blocks when the change comes before the drag starts", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		await change(() =>
			a.editor.getApi(BlockSelectionPlugin).blockSelection.set(["a", "b"]),
		);
		const drop = await drag(a, 1, () => {
			insert(server, 0, "new", "a");
			insert(server, 2, "newer", "b");
		});
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(
			"[new][newer][three][four][one][two]",
		);
		a.close();
	});

	it("takes up the pressed block when the change comes before the drag starts", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		const drop = await drag(a, 1, () => insert(server, 1, "new", "b"));
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][new][three][four][two]");
		a.close();
	});

	it("does nothing and selects nothing when the blocks are gone", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		const drop = await drag(a, 1);
		await change(() => {
			server.doc.transact(() => {
				remove(server, 1);
				insert(server, 0, "new", "b");
			});
		});
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[new][one][three][four]");
		expect(selection(a)).toEqual([]);
		a.close();
	});

	it("moves what is left when some of the blocks are gone", async () => {
		const server = new FakeNotesServer();
		seed(server, lines);
		const a = await open(server);
		await change(() =>
			a.editor.getApi(BlockSelectionPlugin).blockSelection.set(["a", "b"]),
		);
		const drop = await drag(a, 1);
		await change(() => remove(server, 1));
		await drop("four");
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[three][four][one]");
		a.close();
	});
});

describe("an action on selected blocks touches those and no more", () => {
	const blocks = () => ({
		remove: (e: PlateEditor) =>
			e.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes(),
		duplicate: (e: PlateEditor) =>
			e.getTransforms(BlockSelectionPlugin).blockSelection.duplicate(),
		indent: (e: PlateEditor) =>
			e.getTransforms(BlockSelectionPlugin).blockSelection.setIndent(1),
		turn: (e: PlateEditor) =>
			e
				.getTransforms(BlockSelectionPlugin)
				.blockSelection.setNodes({ type: "h1" }),
	});

	it.each([
		["remove", "[one][three][four][[[in column]][[beside]]][last]"],
		[
			"duplicate",
			"[one][two][two][three][four][[[in column]][[beside]]][last]",
		],
		["indent", ALL],
		["turn", ALL],
	] as const)("%s, with an id that several blocks had", async (name, after) => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await select(a, "x");
		await change(() => blocks()[name](a.editor));
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(after);
		const changed = storedPage(server).filter(
			(n) => n.type === "h1" || n.indent === 1,
		);
		expect(changed).toHaveLength(name === "indent" || name === "turn" ? 1 : 0);
		a.close();
	});

	it.each([
		["Delete", "[one][three][four][[[in column]][[beside]]][last]"],
		["Backspace", "[one][three][four][[[in column]][[beside]]][last]"],
	])("the %s key", async (key, after) => {
		const server = new FakeNotesServer();
		seed(server, SHARED);
		const a = await open(server);
		await select(a, "x");
		const input = document.querySelector(".slate-shadow-input") as Element;
		await change(() => {
			fireEvent.keyDown(input, {
				key,
				code: key,
				keyCode: key === "Delete" ? 46 : 8,
				which: key === "Delete" ? 46 : 8,
			});
		});
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe(after);
		a.close();
	});

	it("also when another device puts a block with a selected id into the page", async () => {
		const server = new FakeNotesServer();
		seed(server, [p("one", { id: "a" }), p("two", { id: "b" })]);
		const a = await open(server);
		await select(a, "b");
		await change(() => {
			const root = server.doc.get("content", Y.XmlText);
			const copy = new Y.XmlText();
			copy.setAttribute("type", "p");
			copy.setAttribute("id", "b");
			copy.insert(0, "other device");
			root.insertEmbed(2, copy);
		});
		await change(() =>
			a.editor.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes(),
		);
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][other device]");
		a.close();
	});

	const fromElsewhere = (
		server: FakeNotesServer,
		at: number,
		text: string,
		id?: string,
	) => {
		const block = new Y.XmlText();
		block.setAttribute("type", "p");
		if (id) block.setAttribute("id", id);
		block.insert(0, text);
		server.doc.get("content", Y.XmlText).insertEmbed(at, block);
	};

	it.each([
		["a pasted copy above it", 1, "newcomer"],
		["an empty line, as Enter at its start makes,", 1, ""],
		["a line at the top", 0, "newcomer"],
	])(
		"keeps the selection on its block when the other device brings %s with the same id",
		async (_, at, text) => {
			const server = new FakeNotesServer();
			seed(server, [p("one", { id: "a" }), p("two", { id: "b" })]);
			const a = await open(server);
			await select(a, "b");
			await change(() => fromElsewhere(server, at, text, "b"));
			await change(() =>
				a.editor
					.getTransforms(BlockSelectionPlugin)
					.blockSelection.removeNodes(),
			);
			await expectSame(server, a);
			expect(texts(storedPage(server))).not.toContain("two");
			expect(storedPage(server)).toHaveLength(2);
			a.close();
		},
	);

	it("lets a block that is gone leave the selection, whoever has its id now", async () => {
		const server = new FakeNotesServer();
		seed(server, [
			p("one", { id: "a" }),
			p("two", { id: "b" }),
			p("three", { id: "c" }),
		]);
		const a = await open(server);
		await change(() =>
			a.editor.getApi(BlockSelectionPlugin).blockSelection.set(["b", "c"]),
		);
		// moved by taking it out and putting it in again, as one update: it has no place to follow
		await change(() => {
			server.doc.transact(() => {
				server.doc.get("content", Y.XmlText).delete(1, 1);
				fromElsewhere(server, 0, "moved", "b");
			});
		});
		await change(() =>
			a.editor.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes(),
		);
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[moved][one]");
		a.close();
	});

	it("gives a block that came without an id one only when something goes by it", async () => {
		const server = new FakeNotesServer();
		seed(server, [p("one", { id: "a" }), p("two", { id: "b" })]);
		const a = await open(server);
		await change(() => fromElsewhere(server, 1, "no id"));
		await quiet(a);
		const before = state(server);
		await quiet(a);
		expect(state(server)).toBe(before);
		expect(storedPage(server)[1]?.id).toBeUndefined();
		expect(a.editor.children[1]?.id).toBeUndefined();
		await change(() => {
			end(a.editor, [1]);
			pressEscape(a);
		});
		await expectSame(server, a);
		await change(() =>
			a.editor.getTransforms(BlockSelectionPlugin).blockSelection.removeNodes(),
		);
		await expectSame(server, a);
		expect(texts(storedPage(server))).toBe("[one][two]");
		a.close();
	});
});
