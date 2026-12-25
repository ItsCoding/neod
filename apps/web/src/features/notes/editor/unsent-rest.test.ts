// The smaller ways text kept on a device could come back, fill the storage or get lost: old deletions, a clock set back,
// a full storage, two tabs at once, the background sender.
import { NOTES_CLOSE, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as decoding from "lib0/decoding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { keptApp } from "@/test/kept-app";
import { type Backoff, NotesProvider } from "./collab";
import { FakeNotesServer } from "./test-socket";
import {
	createKeeper,
	sendKept,
	setPlace,
	stopSenders,
	unsentRecords,
} from "./unsent";
import { useNoteDoc } from "./useNoteDoc";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 100, maxMs: 500, jitter: 0 };

let server: FakeNotesServer;

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	setPlace("neod-one");
	server = new FakeNotesServer();
});
afterEach(() => {
	cleanup();
	stopSenders();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const wait = (ms = 5_000) => act(() => vi.advanceTimersByTimeAsync(ms));
const root = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const blocks = (doc: Y.Doc) =>
	(root(doc).toDelta() as { insert: Y.XmlText }[]).map((op) => op.insert);
const textOf = (doc: Y.Doc) =>
	blocks(doc)
		.map((b) => b.toString())
		.join("\n");
function addBlock(doc: Y.Doc, text: string) {
	const block = new Y.XmlText();
	root(doc).insertEmbed(root(doc).length, block);
	block.insert(0, text);
}

async function open() {
	const app = keptApp();
	const view = renderHook(
		() =>
			useNoteDoc(NOTE, {
				createSocket: server.createSocket,
				backoff: FAST,
				label: "Desk",
			}),
		{ wrapper: app.Kept },
	);
	const doc = view.result.current.doc;
	if (!doc) throw new Error("no document");
	const provider = new NotesProvider({
		doc: doc.ydoc,
		awareness: doc.awareness,
		options: doc.provider.options as never,
	});
	act(() => provider.connect());
	await wait(20);
	const block = (at: number) => blocks(doc.ydoc)[at] as Y.XmlText;
	return {
		doc: doc.ydoc,
		type(text: string, at = 0) {
			act(() => block(at).insert(block(at).length, text));
		},
		erase(from: number, length: number, at = 0) {
			act(() => block(at).delete(from, length));
		},
		/** Another page is opened in this window. */
		leave() {
			provider.destroy();
			view.unmount();
		},
		/** The tab is closed, reloaded or crashes: nothing of it runs any more. */
		kill() {
			provider.destroy();
			view.unmount();
			stopSenders();
		},
	};
}

const lose = () => {
	server.reachable = false;
	act(() => server.dropAll());
};
const comeBack = () => {
	server.reachable = true;
	act(() => server.dropAll());
};
const full = () =>
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new DOMException("full", "QuotaExceededError");
	});

describe("deletions in the kept copy", () => {
	it("are only those the server does not have", async () => {
		addBlock(server.doc, "ab".repeat(2000));
		const old = blocks(server.doc)[0] as Y.XmlText;
		for (let at = 1999; at >= 0; at--) old.delete(at * 2, 1);
		const tab = await open();
		lose();
		tab.type("!");
		await wait(500);
		const [record] = unsentRecords(NOTE);
		expect(record?.raw.length).toBeLessThan(500);
		tab.kill();
		comeBack();
		await open();
		await wait();
		expect(textOf(server.doc)).toBe(`${"b".repeat(2000)}!`);
	});

	it("that were made offline reach the page after a reload", async () => {
		addBlock(server.doc, "one two three");
		const tab = await open();
		lose();
		tab.erase(3, 4);
		await wait(500);
		tab.kill();
		comeBack();
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("one three");
		expect(localStorage.length).toBe(0);
	});

	it("that the server had do not delete again what a restored database brought back", async () => {
		addBlock(server.doc, "keep precious");
		addBlock(server.doc, "other");
		const before = Y.encodeStateAsUpdate(server.doc);
		const tab = await open();
		tab.erase(4, 9);
		await wait();
		lose();
		tab.type(" typed", 1);
		await wait(500);
		tab.kill();
		server = new FakeNotesServer();
		Y.applyUpdate(server.doc, before);
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("keep precious\nother typed");
	});
});

describe("a clock that is set back", () => {
	it("does not pause the writing of the copy", async () => {
		addBlock(server.doc, "");
		const tab = await open();
		lose();
		tab.type("one");
		await wait(500);
		vi.setSystemTime(Date.now() - 3_600_000);
		tab.type(" two");
		tab.type(" three");
		await wait(500);
		expect(unsentRecords(NOTE).map((r) => r.text)).toEqual(["one two three"]);
	});
});

describe("a browser that stores nothing", () => {
	it("still sends what was typed when another page is opened while offline", async () => {
		addBlock(server.doc, "Start");
		const tab = await open();
		lose();
		full();
		tab.type(" only in memory");
		await wait(500);
		tab.leave();
		await wait();
		comeBack();
		await wait(20_000);
		expect(textOf(server.doc)).toBe("Start only in memory");
	});

	it("sends it once when the page is opened again before the server is back", async () => {
		addBlock(server.doc, "Start");
		const tab = await open();
		lose();
		full();
		tab.type(" only in memory");
		await wait(500);
		tab.leave();
		await wait();
		await open();
		comeBack();
		await wait(20_000);
		expect(textOf(server.doc)).toBe("Start only in memory");
	});
});

describe("marking a copy as not fitting", () => {
	it("does not bring back one that another tab has just removed", async () => {
		const key = `neo.notes.unsent.${NOTE}.other`;
		localStorage.setItem(
			key,
			JSON.stringify({
				v: 2,
				place: "neod-one",
				base: [[1, 99]],
				update: "AAA=",
				text: "gone meanwhile",
				at: 1,
			}),
		);
		const keeper = createKeeper(new Y.Doc(), NOTE);
		keeper.serverHas(new Map(), true);
		const real = Storage.prototype.getItem;
		let reads = 0;
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
			this: Storage,
			name,
		) {
			const value = real.call(this, name);
			// The other tab has it confirmed right after this one read it.
			if (name === key && ++reads === 1) this.removeItem(key);
			return value;
		});
		keeper.load();
		expect(localStorage.length).toBe(0);
	});
});

describe("the sender of a closed page", () => {
	const leftOver = () => {
		const doc = new Y.Doc();
		addBlock(doc, "left over");
		const keeper = createKeeper(doc, NOTE, {
			belongsTo: { databaseId: "db1", entryId: "entry1" },
		});
		keeper.typed();
		keeper.flush();
	};

	it("keeps the entry of a copy the server refuses", async () => {
		leftOver();
		const receive = server.receive.bind(server);
		server.receive = (socket, data) => {
			const at = decoding.createDecoder(data);
			// anything that brings changes
			if (decoding.readVarUint(at) === 0 && decoding.readVarUint(at) !== 0)
				socket.serverClose(NOTES_CLOSE.TOO_BIG);
			else receive(socket, data);
		};
		sendKept(NOTE, { createSocket: server.createSocket, backoff: FAST });
		await wait();
		expect(unsentRecords(NOTE)).toMatchObject([
			{ refused: true, databaseId: "db1", entryId: "entry1" },
		]);
	});

	it.each([
		["signed out", NOTES_CLOSE.UNAUTHENTICATED],
		["told the page is gone or in the trash", NOTES_CLOSE.GONE],
	])("stops when it is %s", async (_, code) => {
		leftOver();
		let sockets = 0;
		sendKept(NOTE, {
			createSocket: (url) => {
				sockets++;
				const socket = server.createSocket(url);
				setTimeout(
					() =>
						(socket as never as { serverClose(c: number): void }).serverClose(
							code,
						),
					5,
				);
				return socket;
			},
			backoff: FAST,
		});
		await wait(60_000);
		expect(sockets).toBe(1);
		expect(unsentRecords(NOTE)).toHaveLength(1);
	});
});
