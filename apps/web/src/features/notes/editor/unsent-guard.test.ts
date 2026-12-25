// What the kept copy holds, and when it may be sent: only what the server does not have, only to the same Notes, and only
// while the server still has what that text was typed onto.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { keptApp } from "@/test/kept-app";
import { type Backoff, NotesProvider } from "./collab";
import { FakeNotesServer } from "./test-socket";
import {
	onlyInWindow,
	sendKept,
	setPlace,
	stopSender,
	stopSenders,
	takesNoChanges,
	unsentRecords,
	unsentText,
} from "./unsent";
import { useNoteDoc } from "./useNoteDoc";

const NOTE = "n00000000001";
/** How many random runs; more by hand with UNSENT_RUNS. */
const RUNS = Number(import.meta.env.VITE_UNSENT_RUNS ?? 10);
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
	setPlace(undefined);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const wait = (ms = 5_000) => act(() => vi.advanceTimersByTimeAsync(ms));

// A page as slate-yjs holds it: the root text, and one nested text for each block.
const root = (doc: Y.Doc) => doc.get("content", Y.XmlText);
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

async function open(on = server) {
	const app = keptApp();
	const view = renderHook(
		() =>
			useNoteDoc(NOTE, {
				createSocket: on.createSocket,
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
	return {
		doc: doc.ydoc,
		type(text: string, block = 0) {
			act(() => {
				const at = blocks(doc.ydoc)[block] as Y.XmlText;
				at.insert(at.length, text);
			});
		},
		line(text: string) {
			act(() => addBlock(doc.ydoc, text));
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
/** Everything this browser holds, as readable as it can be made. */
const stored = () =>
	Array.from({ length: localStorage.length }, (_, i) => {
		const raw = localStorage.getItem(localStorage.key(i) as string) as string;
		let bytes = "";
		try {
			const { update } = JSON.parse(raw);
			if (update) bytes = Buffer.from(update, "base64").toString("utf8");
		} catch {
			// Not a copy.
		}
		return raw + bytes;
	}).join("\n");

/** A block inside another, or in the page: with text, or with the blocks handed in. */
function put(into: Y.XmlText, type: string, inside: string | Shape[]) {
	const made = new Y.XmlText();
	into.insertEmbed(into.length, made);
	made.setAttribute("type", type);
	if (typeof inside === "string") made.insert(0, inside);
	else for (const [kind, more] of inside) put(made, kind, more);
}
type Shape = [string, string | Shape[]];
/** The blocks in a block; none in a line of text. */
const inside = (of: Y.XmlText): Y.XmlText[] =>
	(of.toDelta() as { insert: unknown }[]).flatMap((op) =>
		op.insert instanceof Y.XmlText ? [op.insert] : [],
	);
/** Every block of the page, at any depth, with where it is. */
const everyBlock = (
	of: Y.XmlText,
): { parent: Y.XmlText; index: number; node: Y.XmlText }[] =>
	inside(of).flatMap((node, index) => [
		{ parent: of, index, node },
		...everyBlock(node),
	]);
const linesOf = (doc: Y.Doc) =>
	everyBlock(root(doc))
		.map((b) => b.node)
		.filter((node) => [undefined, "p"].includes(node.getAttribute("type")));
const wordsIn = (doc: Y.Doc) => linesOf(doc).map((line) => line.toString());
/** The block at a path of positions. */
const at = (doc: Y.Doc, ...path: number[]) =>
	path.reduce((of, i) => inside(of)[i] as Y.XmlText, root(doc));

/** A server with its own page. */
function serverWith(...lines: string[]) {
	const made = new FakeNotesServer();
	for (const line of lines) addBlock(made.doc, line);
	return made;
}
/** A server as it is after its database went back to what it was at `state`. */
function restored(state: Uint8Array) {
	const made = new FakeNotesServer();
	Y.applyUpdate(made.doc, state);
	return made;
}

describe("the kept copy", () => {
	it("takes back its view-only mark when the sender of a closed page gives up", async () => {
		server = serverWith("Keep");
		server.viewOnly = true;
		const tab = await open();
		tab.type(" typed");
		await wait(500);
		tab.kill();
		sendKept(NOTE, { createSocket: server.createSocket, backoff: FAST });
		await wait();
		expect(takesNoChanges(NOTE)).toBe(true);
		stopSender(NOTE);
		expect(takesNoChanges(NOTE)).toBe(false);
		expect(unsentText(NOTE)).toBe("typed");
	});

	it("removes a copy of the old form, which held the whole page", () => {
		localStorage.setItem(
			"neo.notes.unsent.n00000000001.old",
			JSON.stringify({ v: 1, update: "AAA=", text: "A whole page", at: 1 }),
		);
		expect(unsentRecords()).toEqual([]);
		expect(localStorage.length).toBe(0);
	});

	it("holds what the server does not have, and nothing of what it has", async () => {
		server = serverWith("Alpha from the server");
		const tab = await open();
		tab.type(" bravo");
		await wait();
		expect(localStorage.length).toBe(0);
		lose();
		tab.type(" charlie");
		await wait(500);
		expect(stored()).toContain("charlie");
		expect(stored()).not.toContain("Alpha");
		expect(stored()).not.toContain("bravo");
		expect(unsentText(NOTE)).toBe("charlie");
	});

	it("goes to its page also when the Notes got a new id: a page that is here is the page it was typed into", async () => {
		server = serverWith("Mine");
		const tab = await open();
		lose();
		tab.type(" kept words");
		await wait(500);
		tab.kill();
		// another window: one keeps the first it heard
		setPlace(undefined);
		setPlace("neod-two");
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Mine kept words");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("is not sent by itself once the server went back to an older state", async () => {
		server = serverWith("Old");
		const before = Y.encodeStateAsUpdate(server.doc);
		const tab = await open();
		tab.line("Written and later deleted");
		await wait();
		lose();
		tab.type(" offline words", 1);
		await wait(500);
		tab.kill();
		server = restored(before);
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Old");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
		expect(unsentText(NOTE)).toBe("offline words");
	});

	it("is not sent when the block it was typed into is gone (a restored version, another device)", async () => {
		server = serverWith("Keep", "Block");
		const tab = await open();
		lose();
		tab.type(" typed offline", 1);
		await wait(500);
		tab.kill();
		// The page is put back to a version without that block.
		root(server.doc).delete(1, 1);
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Keep");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
		expect(unsentText(NOTE)).toBe("typed offline");
	});

	it("does not take away a line that somebody wrote into after it was removed here", async () => {
		server = serverWith("Keep", "shopping");
		const tab = await open();
		lose();
		act(() => root(tab.doc).delete(1, 1));
		await wait(500);
		tab.kill();
		const line = blocks(server.doc)[1] as Y.XmlText;
		line.insert(line.length, ": bread");
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Keep\nshopping: bread");
		// told, not silent
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true, cut: true }]);
	});

	it("sends a kept copy as an exchange, not as typing: the server then keeps a version of a line it takes away", async () => {
		server = serverWith("Keep", "shopping");
		const tab = await open();
		lose();
		act(() => root(tab.doc).delete(1, 1));
		await wait(500);
		tab.kill();
		const types: number[] = [];
		const receive = server.receive.bind(server);
		vi.spyOn(server, "receive").mockImplementation((socket, data) => {
			// sync messages that change the page: a step 2 (1) or an update (2)
			if (data[0] === 0 && data[1] !== 0) types.push(data[1] as number);
			receive(socket, data);
		});
		server.reachable = true;
		// as a real server: its own question comes before the answer to ours, so the copy goes in after the exchange
		server.latency = 10;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Keep");
		expect(new Set(types)).toEqual(new Set([1]));
	});

	it("removes a line that is as it was when it was removed here", async () => {
		server = serverWith("Keep", "shopping");
		const tab = await open();
		lose();
		act(() => root(tab.doc).delete(1, 1));
		await wait(500);
		tab.kill();
		server.reachable = true;
		await open();
		await wait();
		expect(textOf(server.doc)).toBe("Keep");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	const two: Shape[] = [
		["p", "shopping"],
		["p", "other"],
	];
	const tabbed: Shape = [
		"tabs",
		[
			["tab", [["p", "shopping"]]],
			["tab", [["p", "other"]]],
		],
	];
	/** What is on the page beside its first line, and how this tab takes "shopping" away. */
	const within: [string, Shape, (doc: Y.Doc) => void][] = [
		[
			"a line in a tab",
			["tabs", [["tab", two]]],
			(doc) => at(doc, 1, 0).delete(0, 1),
		],
		["a line in a box", ["box", two], (doc) => at(doc, 1).delete(0, 1)],
		[
			"a line in a column",
			[
				"column_group",
				[
					["column", two],
					["column", [["p", "right"]]],
				],
			],
			(doc) => at(doc, 1, 0).delete(0, 1),
		],
		[
			"a line in a table cell",
			["table", [["tr", [["td", two]]]]],
			(doc) => at(doc, 1, 0, 0).delete(0, 1),
		],
		["a removed tab", tabbed, (doc) => at(doc, 1).delete(0, 1)],
		[
			"a moved tab",
			tabbed,
			(doc) => {
				at(doc, 1).delete(0, 1);
				put(at(doc, 1), "tab", [["p", "shopping"]]);
			},
		],
	];
	const later: [string, () => Promise<unknown>][] = [
		["the page is opened again", () => open()],
		[
			"the copy is sent in the background",
			async () =>
				sendKept(NOTE, { createSocket: server.createSocket, backoff: FAST }),
		],
	];
	describe.each(later)("when %s", (_, again) => {
		it.each(within)(
			"%s that somebody wrote into since stays",
			async (_name, shape, remove) => {
				server = serverWith("Keep");
				server.doc.transact(() => put(root(server.doc), ...shape));
				const tab = await open();
				lose();
				act(() => remove(tab.doc));
				await wait(500);
				tab.kill();
				const line = linesOf(server.doc).find(
					(l) => l.toString() === "shopping",
				) as Y.XmlText;
				line.insert(line.length, ": bread");
				const before = wordsIn(server.doc);
				server.reachable = true;
				await again();
				await wait();
				expect(wordsIn(server.doc)).toEqual(before);
				expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
			},
		);

		it.each([
			["a tab", ["tabs", [["tab", two]]] as Shape, [1, 0]],
			["a table", ["table", [["tr", [["td", two]]]]] as Shape, [1, 0, 0]],
		])("ordinary edits inside %s still go in", async (_name, shape, path) => {
			server = serverWith("Keep");
			server.doc.transact(() => put(root(server.doc), ...shape));
			const tab = await open();
			lose();
			act(() => {
				const holder = at(tab.doc, ...path);
				const first = at(tab.doc, ...path, 0);
				first.insert(first.length, " list");
				holder.delete(1, 1);
			});
			await wait(500);
			tab.kill();
			const top = at(server.doc, 0);
			top.insert(top.length, " this");
			server.reachable = true;
			await again();
			await wait();
			expect(wordsIn(server.doc)).toEqual(["Keep this", "shopping list"]);
			expect(unsentRecords(NOTE)).toEqual([]);
		});
	});

	it("keeps the words when the block goes while the tab is still open", async () => {
		server = serverWith("Keep", "Block");
		const tab = await open();
		lose();
		tab.type(" typed offline", 1);
		await wait(500);
		root(server.doc).delete(1, 1);
		comeBack();
		await wait();
		expect(unsentText(NOTE)).toBe("typed offline");
		expect(unsentRecords(NOTE)).toMatchObject([{ stale: true }]);
	});

	it("keeps both when a second block goes after the first", async () => {
		server = serverWith("Keep", "One", "Two");
		const tab = await open();
		for (const [words, at] of [
			[" first loss", 1],
			[" second loss", 1],
		] as const) {
			lose();
			tab.type(words, at);
			await wait(500);
			root(server.doc).delete(at, 1);
			comeBack();
			await wait();
		}
		expect(unsentText(NOTE)).toContain("first loss");
		expect(unsentText(NOTE)).toContain("second loss");
	});

	it("of an old and a new tab both reach the page, each once", async () => {
		server = serverWith("Start");
		const old = await open();
		lose();
		old.line("from the old tab");
		await wait(500);
		comeBack();
		server.reachable = false;
		act(() => server.dropAll());
		addBlock(server.doc, "from another device");
		server.reachable = true;
		const young = await open();
		lose();
		young.line("from the new tab");
		await wait(500);
		old.kill();
		young.kill();
		comeBack();
		await open();
		await wait();
		const page = textOf(server.doc);
		for (const line of [
			"Start",
			"from the old tab",
			"from another device",
			"from the new tab",
		])
			expect(page.split(line)).toHaveLength(2);
		expect(localStorage.length).toBe(0);
	});

	it("of a full storage is left as it was, and the tab still sends everything", async () => {
		server = serverWith("Start");
		const tab = await open();
		lose();
		tab.type(" kept");
		await wait(500);
		const set = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(() => {
				throw new DOMException("full", "QuotaExceededError");
			});
		tab.type(" only here");
		await wait(500);
		// The browser has the older copy, the window the newer one.
		expect(stored()).not.toContain("only here");
		expect(unsentText(NOTE)).toBe("kept only here");
		comeBack();
		await wait();
		set.mockRestore();
		expect(textOf(server.doc)).toBe("Start kept only here");
		expect(localStorage.length).toBe(0);
	});

	// 629: a letter one tab never heard the server take, deleted by another, and then the server was put back.
	const flat = [...Array.from({ length: RUNS }, (_, i) => i + 1), 629];
	it.each([
		...flat.map((seed) => [seed, "flat"] as const),
		// the same with tabs and tables made and taken away, and typed into
		...flat.map((seed) => [seed, "nested"] as const),
	])(
		"loses and doubles no letter over reloads, lost connections, old servers, a set clock and a full storage (%i, %s)",
		async (seed, pages) => {
			const nested = pages === "nested";
			let state = seed * 7919;
			const random = (n: number) => {
				state = (state * 48271) % 2147483647;
				return state % n;
			};
			server = serverWith("");
			type Tab = Awaited<ReturnType<typeof open>>;
			const tabs: Tab[] = [await open(), await open()];
			const offline = () => server.reachable === false;
			let next = 0x4e00;
			const typed = new Set<string>();
			const deleted = new Set<string>();
			/** What a server has had, and what a server that was put back brought with it. */
			const had = new Set<string>();
			const brought = new Set<string>();
			let snapshot: Uint8Array | null = null;
			let wentBack = false;
			let full: ReturnType<typeof vi.spyOn> | null = null;
			const textIn = (doc: Y.Doc) =>
				nested ? wordsIn(doc).join("") : textOf(doc);
			const look = () => {
				for (const letter of textIn(server.doc)) had.add(letter);
			};
			/** After the last write: whether closing now loses nothing (else the browser asks first). */
			const written = async () => {
				await wait(300);
				return !onlyInWindow();
			};
			const room = () => {
				full?.mockRestore();
				full = null;
			};
			if (nested) {
				server = new FakeNotesServer();
				put(root(server.doc), "p", "");
				for (const tab of tabs) tab.kill();
				tabs[0] = await open();
				tabs[1] = await open();
			}
			/** Whatever a server holds, however briefly: a line it has taken may go again a moment later. */
			const watched = () => server.doc.on("update", look);
			watched();
			for (let step = 0; step < 80; step++) {
				const at = random(2);
				const tab = tabs[at] as Tab;
				const lines = nested ? linesOf(tab.doc) : blocks(tab.doc).slice(0, 1);
				const block = lines[nested ? random(lines.length || 1) : 0];
				const action = random(14);
				if (action < 5 && block) {
					const letter = String.fromCharCode(next++);
					typed.add(letter);
					act(() => block.insert(random(block.length + 1), letter));
				} else if (action === 5 && block && block.length > 0) {
					const where = random(block.length);
					deleted.add(block.toString()[where] as string);
					act(() => block.delete(where, 1));
				} else if (action === 6) {
					offline() ? comeBack() : lose();
				} else if (action === 7 && (await written())) {
					// reloaded at any moment after the last write
					tab.kill();
					const was = server.reachable;
					server.reachable = true;
					tabs[at] = await open();
					if (!was) lose();
				} else if (action === 8) {
					snapshot ??= Y.encodeStateAsUpdate(server.doc);
				} else if (
					action === 9 &&
					snapshot &&
					random(3) === 0 &&
					(await written())
				) {
					// The database goes back while no tab is open.
					look();
					// A deletion goes with the database that took it: what a tab still holds as not sent comes back with it.
					const now = textIn(server.doc);
					for (const record of unsentRecords(NOTE).filter(
						// (one marked like this is never sent again)
						(r) => !r.stale && !r.refused,
					))
						for (const letter of record.text)
							if (had.has(letter) && !now.includes(letter)) brought.add(letter);
					for (const one of tabs) one.kill();
					server = restored(snapshot);
					watched();
					snapshot = null;
					wentBack = true;
					for (const letter of textIn(server.doc)) brought.add(letter);
					tabs[0] = await open();
					tabs[1] = await open();
				} else if (action === 10) {
					vi.setSystemTime(Date.now() - 3_600_000);
				} else if (action === 11) {
					if (full) room();
					else
						full = vi
							.spyOn(Storage.prototype, "setItem")
							.mockImplementation(() => {
								throw new DOMException("full", "QuotaExceededError");
							});
				} else if (action === 12 && nested) {
					const letter = String.fromCharCode(next++);
					typed.add(letter);
					// in one go, as the editor makes a block: never one without its type
					act(() =>
						tab.doc.transact(() =>
							put(
								root(tab.doc),
								...(random(2)
									? (["tabs", [["tab", [["p", letter]]]]] as Shape)
									: (["table", [["tr", [["td", [["p", letter]]]]]]] as Shape)),
							),
						),
					);
				} else if (action === 13 && nested) {
					// a line, a cell, a tab or all of them goes, never the first line of the page
					const all = everyBlock(root(tab.doc)).slice(1);
					const gone = all[random(all.length || 1)];
					if (gone)
						act(() => {
							const lost = [
								gone.node,
								...everyBlock(gone.node).map((b) => b.node),
							];
							for (const line of lost)
								if (line.getAttribute("type") === "p")
									for (const letter of line.toString()) deleted.add(letter);
							gone.parent.delete(gone.index, 1);
						});
				}
				await wait([20, 300, 1500][random(3)]);
				look();
			}
			room();
			comeBack();
			await wait(40_000);
			look();
			// What only the window holds goes with it (the browser asks first): it is offered until then.
			const windows = onlyInWindow()
				? unsentRecords(NOTE).flatMap((r) => [...r.text])
				: [];
			for (const tab of tabs) tab.kill();
			for (let round = 0; round < 2; round++) {
				const last = await open();
				await wait(40_000);
				last.kill();
			}
			look();
			const page = [...textIn(server.doc)];
			// A removal that was not made, because somebody had written there, says so.
			const held = unsentRecords(NOTE).some((r) => r.stale || r.refused);
			const kept = new Set([
				...windows,
				...unsentRecords(NOTE).flatMap((r) => [...r.text]),
			]);
			// none twice
			expect(new Set(page).size).toBe(page.length);
			// none lost: on the server, offered to be copied, or gone with the database that was put back
			expect(
				[...typed].filter(
					(letter) =>
						!deleted.has(letter) &&
						!page.includes(letter) &&
						!kept.has(letter) &&
						!had.has(letter),
				),
			).toEqual([]);
			// none back, but what the old database itself brought
			if (!(nested && held))
				expect(
					page.filter((letter) => deleted.has(letter) && !brought.has(letter)),
				).toEqual([]);
			// Without a database that went back, everything arrives and nothing stays here.
			// (nested: a line taken away while another tab typed into it takes that along, as in any shared page)
			if (!wentBack && !nested) {
				expect(page.sort()).toEqual(
					[...typed].filter((letter) => !deleted.has(letter)).sort(),
				);
				expect({ ...localStorage }).toEqual({});
			}
		},
		60_000,
	);
});
