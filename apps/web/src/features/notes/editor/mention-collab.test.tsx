// Mentions and cards on two devices: typing beside them at once, removing while the other types, undo in one step.
import {
	mentionElement,
	NOTES_YJS_CONTENT_KEY,
	thingCardElement,
} from "@neo/shared";
import { act, render, waitFor } from "@testing-library/react";
import { createPlatePlugin, type PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { fill, type Node, p, readYjs, t } from "./drawn-fixture";
import { NoteEditor } from "./Editor";
import { putCard, putMention, setCard } from "./mention-transforms";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const captured: { editors: PlateEditor[] } = { editors: [] };

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "mentionCapture",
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

const mention = mentionElement("machine", "m-1", "build-vm") as Node;
const card = {
	...(thingCardElement("stack", "stack-1", "photos") as Node),
	id: "cardid0001",
};
const page = [p(t("see "), mention, t(" now")), card, p(t("end"))];

beforeEach(() => {
	installEditorDom();
	vi.stubGlobal("IntersectionObserver", undefined);
});
afterEach(() => {
	for (const unmount of views.splice(0)) unmount();
	captured.editors = [];
});

const shape = (server: FakeNotesServer) =>
	stored(server).map((n) => [n.type, n.children?.map((c) => c.type ?? c.text)]);

describe("mentions and cards on two devices", () => {
	it("merge what both type right beside a mention", async () => {
		const { server, first, second } = await two(page);
		await atOnce(server, () => {
			first.tf.insertText("A", { at: { path: [0, 0], offset: 4 } });
			second.tf.insertText("B", { at: { path: [0, 2], offset: 0 } });
		});
		expect(words(stored(server)[0] as Node)).toBe("see A|build-vm|B now");
		same(first, second, server);
	});

	it("stay alike when one removes a mention the other types beside", async () => {
		const { server, first, second } = await two(page);
		await atOnce(server, () => {
			first.tf.removeNodes({ at: [0, 1] });
			second.tf.insertText("B", { at: { path: [0, 2], offset: 0 } });
		});
		expect(words(stored(server)[0] as Node).replaceAll("|", "")).toBe(
			"see B now",
		);
		same(first, second, server);
	});

	it("puts a mention in and takes it back as one step", async () => {
		const { server, first } = await two([p(t("start "))]);
		const before = shape(server);
		await act(async () => {
			first.tf.select({ path: [0, 0], offset: 6 });
			putMention(first, "server", "srv-0123abcd", "pi-attic");
		});
		await settle();
		expect(words(stored(server)[0] as Node)).toContain("pi-attic");
		await act(async () => first.tf.undo());
		await settle();
		expect(shape(server)).toEqual(before);
	});

	it("puts a card in and takes it back as one step", async () => {
		const { server, first } = await two([p(t("start")), p(t("end"))]);
		const before = shape(server);
		await act(async () => {
			first.tf.select({ path: [0, 0], offset: 5 });
			putCard(first, "machine", "m-1", "build-vm");
		});
		await settle();
		expect(stored(server).map((n) => n.type)).toEqual(["p", "thing_card", "p"]);
		await act(async () => first.tf.undo());
		await settle();
		expect(shape(server)).toEqual(before);
	});

	it("changes what a card shows as one step, and the block keeps its id", async () => {
		const { server, first, second } = await two(page);
		await act(async () => {
			setCard(first, first.children[1] as never, "machine", "m-2", "mail-vm");
		});
		await settle();
		expect(stored(server)[1]).toMatchObject({
			id: "cardid0001",
			kind: "machine",
			ref: "m-2",
		});
		expect(words(stored(server)[1] as Node)).toBe("mail-vm");
		same(first, second, server);
		await act(async () => first.tf.undo());
		await settle();
		expect(stored(server)[1]).toMatchObject({ kind: "stack", ref: "stack-1" });
		expect(words(stored(server)[1] as Node)).toBe("photos");
		same(first, second, server);
	});
});

describe("a card changed on two devices", () => {
	it("has one name, not both run together", async () => {
		const { server, first, second } = await two(page);
		const set = (editor: PlateEditor, ref: string, name: string) =>
			setCard(editor, editor.children[1] as never, "stack", ref, name);
		await atOnce(server, () => {
			set(first, "stack-2", "immich");
			set(second, "stack-3", "nextcloud");
		});
		await settle();
		const made = stored(server)[1] as Node & { ref: string };
		expect(words(made).replaceAll("|", "")).toBe(
			made.ref === "stack-2" ? "immich" : "nextcloud",
		);
		same(first, second, server);
	});

	it.each(["first", "second"])(
		"never mixes the kind of one choice with the id of the other (%s changes the kind)",
		async (who) => {
			const { server, first, second } = await two(page);
			const [changes, keeps] =
				who === "first" ? [first, second] : [second, first];
			await atOnce(server, () => {
				const card = (e: PlateEditor) => e.children[1] as never;
				setCard(changes, card(changes), "machine", "m-2", "build");
				setCard(keeps, card(keeps), "stack", "stack-2", "immich");
			});
			await settle();
			const made = stored(server)[1] as Node & {
				kind: string;
				ref: string;
			};
			expect([made.kind, made.ref, words(made).replaceAll("|", "")]).toEqual(
				made.ref === "m-2"
					? ["machine", "m-2", "build"]
					: ["stack", "stack-2", "immich"],
			);
			same(first, second, server);
		},
	);
});
