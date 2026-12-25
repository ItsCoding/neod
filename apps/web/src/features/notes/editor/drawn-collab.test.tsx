// Drawn things on two devices: typing at the same place, deleting while the other types, undo in one step.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { act, render, waitFor } from "@testing-library/react";
import { createPlatePlugin, type PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
	box,
	fill,
	formula,
	type Node,
	p,
	readYjs,
	t,
	tab,
	tabs,
} from "./drawn-fixture";
import { removeTab, renameTab, writeSource } from "./drawn-transforms";
import { NoteEditor } from "./Editor";
import { findMatches, replaceAll } from "./find";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { setBlockColour, setColour } from "./text-style";
import { insertBlock } from "./transforms";

const captured: { editors: PlateEditor[] } = { editors: [] };

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "drawnCapture",
		useHooks: ({ editor }) => {
			const seen = editor as unknown as PlateEditor;
			if (!captured.editors.includes(seen)) captured.editors.push(seen);
		},
	});
	return { NotesEditorKit: [...actual.NotesEditorKit, Capture] };
});

const settle = () => act(() => new Promise((done) => setTimeout(done, 100)));
const views: (() => void)[] = [];

async function device(server: FakeNotesServer) {
	const before = captured.editors.length;
	const view = render(
		<NoteEditor createSocket={server.createSocket} noteId="fixturenote1" />,
	);
	views.push(view.unmount);
	await waitFor(() =>
		expect(captured.editors[before]?.children.length).toBeTruthy(),
	);
	await settle();
	return captured.editors[before] as PlateEditor;
}

const stored = (server: FakeNotesServer) =>
	readYjs(server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText));

async function two(blocks: Node[]) {
	const server = new FakeNotesServer();
	fill(server.doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText), blocks);
	return { server, first: await device(server), second: await device(server) };
}

/** Both do their part before either hears of the other. */
async function atOnce(server: FakeNotesServer, edits: () => void) {
	const held: Parameters<FakeNotesServer["receive"]>[] = [];
	const hold = vi
		.spyOn(server, "receive")
		.mockImplementation((...message) => void held.push(message));
	await act(async () => edits());
	await settle();
	hold.mockRestore();
	await act(async () => {
		for (const message of held) server.receive(...message);
	});
	await settle();
}

const words = (node: Node): string =>
	node.text ?? (node.children ?? []).map(words).join("|");
const same = (a: PlateEditor, b: PlateEditor, server: FakeNotesServer) => {
	const read = (nodes: unknown) =>
		(nodes as Node[]).map(words).join("\n").replace(/\|\|+/g, "|");
	expect(read(a.children)).toBe(read(stored(server)));
	expect(read(b.children)).toBe(read(stored(server)));
};

const page = [
	tabs(tab("one", p(t("shared words"))), tab("two", p(t("more")))),
	formula("ab"),
	p(t("end")),
];

beforeEach(() => {
	installEditorDom();
	vi.stubGlobal("IntersectionObserver", undefined);
});
afterEach(() => {
	for (const unmount of views.splice(0)) unmount();
	captured.editors = [];
});

describe("drawn things on two devices", () => {
	it("merge what is typed into one tab, one formula and one name", async () => {
		const { server, first, second } = await two(page);
		await atOnce(server, () => {
			first.tf.insertText("1", { at: { path: [0, 0, 1, 0], offset: 0 } });
			second.tf.insertText("2", { at: { path: [0, 0, 1, 0], offset: 12 } });
			writeSource(first, first.children[1] as never, "xab");
			writeSource(second, second.children[1] as never, "aby");
			writeSource(
				first,
				(first.children[0] as never as Node).children?.[0]
					?.children?.[0] as never,
				"build one",
			);
			writeSource(
				second,
				(second.children[0] as never as Node).children?.[0]
					?.children?.[0] as never,
				"one-vm",
			);
		});
		const content = stored(server);
		expect(words(content[1] as Node)).toBe("xaby");
		expect(words(content[0] as Node)).toBe(
			"build one-vm|1shared words2|two|more",
		);
		same(first, second, server);
	});

	it("stay alike when one deletes a tab the other types in, and it is one undo", async () => {
		const { server, first, second } = await two(page);
		await atOnce(server, () => {
			removeTab(first, first.children[0] as never, 0);
			second.tf.insertText("typed ", {
				at: { path: [0, 0, 1, 0], offset: 0 },
			});
		});
		expect(words(stored(server)[0] as Node)).toBe("two|more");
		same(first, second, server);
		await act(async () => first.tf.undo());
		await settle();
		expect(words(stored(server)[0] as Node)).toMatch(/^one\|.*\|two\|more$/);
		expect(words(stored(server)[0] as Node)).toContain("shared words");
		same(first, second, server);
	});

	it.each(["action_box_tip", "action_tabs", "equation", "action_diagram"])(
		"is put in and taken back as one step: %s",
		async (type) => {
			const { server, first } = await two([
				p(t("start")),
				p(t("")),
				p(t("end")),
			]);
			await act(async () => {
				first.tf.select({ path: [1, 0], offset: 0 });
				insertBlock(first, type);
			});
			await settle();
			expect(stored(server)).toHaveLength(3);
			expect(stored(server)[1]?.type).not.toBe("p");
			await act(async () => first.tf.undo());
			await settle();
			expect(stored(server).map((n) => [n.type, words(n)])).toEqual([
				["p", "start"],
				["p", ""],
				["p", "end"],
			]);
		},
	);

	it("keep the ids of their blocks", async () => {
		const { server, first } = await two([
			box("note", "a", { id: "boxid00001" }),
			formula("x"),
			p(t("end")),
		]);
		await act(async () => {
			first.tf.insertText("b", { at: { path: [0, 0], offset: 1 } });
		});
		await settle();
		expect(stored(server)[0]?.id).toBe("boxid00001");
	});
});

describe("replace all", () => {
	it("is one step of undo, also right after typing, and reaches the other device", async () => {
		const { server, first, second } = await two([
			p(t("a bean, a bean")),
			tabs(tab("one", p(t("bean in a tab")))),
		]);
		await act(async () => {
			first.tf.insertText("!", { at: { path: [0, 0], offset: 14 } });
		});
		await settle();
		await act(async () => replaceAll(first, findMatches(first, "bean"), "pea"));
		await settle();
		expect(words(stored(server)[0] as Node)).toBe("a pea, a pea!");
		same(first, second, server);
		await act(async () => first.tf.undo());
		await settle();
		expect(words(stored(server)[0] as Node)).toBe("a bean, a bean!");
		expect(findMatches(second, "bean")).toHaveLength(3);
		same(first, second, server);
	});
});

describe("a date chip", () => {
	it("changed on one device keeps what the other types beside it", async () => {
		const date = (day: string) => ({
			type: "date",
			neoInline: true,
			neoVoid: true,
			children: [t(day)],
		});
		const { server, first, second } = await two([
			p(t("sow "), date("2027-02-15"), t(" indoors")),
		]);
		await atOnce(server, () => {
			writeSource(first, first.children[0]?.children[1] as never, "2027-03-01");
			second.tf.insertText("!", { at: { path: [0, 2], offset: 8 } });
		});
		expect(words(stored(server)[0] as Node)).toBe("sow |2027-03-01| indoors!");
		same(first, second, server);
		await act(async () => first.tf.undo());
		await settle();
		expect(words(stored(server)[0] as Node)).toBe("sow |2027-02-15| indoors!");
		same(first, second, server);
	});
});

describe("two devices colour the same line", () => {
	const range = (from: number, to: number) => ({
		anchor: { path: [0, 0], offset: from },
		focus: { path: [0, 0], offset: to },
	});
	/** What the editor shows: each piece of the line with its colours. */
	const look = (nodes: unknown) =>
		(nodes as Node[]).map((block) => {
			const { id, children, ...own } = block as unknown as Record<
				string,
				unknown
			> & { children: Record<string, unknown>[] };
			return { own, children };
		});

	it.each([
		[
			"words of it",
			(a: PlateEditor) => {
				a.tf.select(range(0, 8));
				setColour(a, "textColor", "red");
			},
			(b: PlateEditor) => {
				b.tf.select(range(4, 12));
				setColour(b, "textColor", "blue");
			},
		],
		[
			"one the letters, one the ground",
			(a: PlateEditor) => {
				a.tf.select(range(0, 8));
				setColour(a, "textColor", "red");
			},
			(b: PlateEditor) => {
				b.tf.select(range(4, 12));
				setColour(b, "textBg", "yellow");
			},
		],
		[
			"the whole line",
			(a: PlateEditor) => setBlockColour(a, "textColor", "red", [[0]]),
			(b: PlateEditor) => setBlockColour(b, "textColor", "blue", [[0]]),
		],
	])("%s: both end alike, and no letter is lost", async (_, mine, theirs) => {
		const { server, first, second } = await two([p(t("twelve beans"))]);
		await atOnce(server, () => {
			mine(first);
			theirs(second);
		});
		expect(look(first.children)).toEqual(look(second.children));
		expect(words(stored(server)[0] as Node).replaceAll("|", "")).toBe(
			"twelve beans",
		);
		expect(JSON.stringify(first.children)).toMatch(/"text(Color|Bg)"/);
	});
});

it("two devices each delete one of two tabs: the page stands and can be typed in", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { server, first, second } = await two([
		tabs(tab("one", p(t("a"))), tab("two", p(t("b")))),
		p(t("after")),
	]);
	await atOnce(server, () => {
		removeTab(first, first.children[0] as never, 0);
		removeTab(second, second.children[0] as never, 1);
	});
	// opened anew: what is stored is drawn
	const third = await device(server);
	expect(words(third.children.at(-1) as Node)).toContain("after");
	await act(async () => third.tf.insertText("!", { at: third.api.end([]) }));
});

describe("signs of two units in a name or a formula", () => {
	it.each([
		["two faces that share their first half", "a😀b", "a😁b", ["😀", "😁"]],
		["two flags", "🇩🇪", "🇩🇰", ["🇩🇪", "🇩🇰"]],
		["joined faces", "x👨‍👩‍👧y", "x👨‍👩‍👦y", ["👨‍👩‍👧", "👨‍👩‍👦"]],
		["a letter more", "aaa", "aaaa", ["", "a"]],
		["a letter in the middle", "ac", "abc", ["", "b"]],
	])("%s is cut at whole signs for every device", async (_, from, to, cut) => {
		const { server, first, second } = await two([tabs(tab(from, p(t("x"))))]);
		const operations: { type: string; text?: string }[] = [];
		const { apply } = first.tf;
		first.tf.apply = (operation) => {
			if (operation.type.endsWith("_text")) operations.push(operation as never);
			apply(operation);
		};
		const [tabsElement] = first.children as never as [{ children: never[] }];
		await act(async () =>
			renameTab(first, tabsElement.children[0] as never, to),
		);
		await settle();
		const named = (nodes: unknown) =>
			words((nodes as Node[])[0]?.children?.[0]?.children?.[0] as Node);
		expect(named(stored(server))).toBe(to);
		expect(named(second.children)).toBe(to);
		expect([
			operations.find((o) => o.type === "remove_text")?.text ?? "",
			operations.find((o) => o.type === "insert_text")?.text ?? "",
		]).toEqual(cut);
	});
});
