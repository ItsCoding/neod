// Text typed without a connection: kept on this device until the server has it.
import { NOTES_CLOSE } from "@neo/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { allowedMore, watchReturn } from "@/lib/allowed-more";
import { keptApp } from "@/test/kept-app";
import { type Backoff, NotesProvider } from "./collab";
import { fill, p, readYjs, t, tab, tabs } from "./drawn-fixture";
import { FakeNotesServer } from "./test-socket";
import { stopSenders, unsentRecords, unsentText } from "./unsent";
import { type NoteDocOptions, useNoteDoc } from "./useNoteDoc";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 100, maxMs: 500, jitter: 0 };

let server: FakeNotesServer;

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	server = new FakeNotesServer();
});
afterEach(() => {
	cleanup();
	stopSenders();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const wait = (ms = 5_000) => act(() => vi.advanceTimersByTimeAsync(ms));

/** A page as one tab has it open: the hook, and the provider Plate would build from it. */
async function open(
	on = server,
	options: NoteDocOptions = {},
	app = keptApp(),
) {
	const view = renderHook(
		() =>
			useNoteDoc(NOTE, {
				createSocket: on.createSocket,
				backoff: FAST,
				label: "Desk",
				...options,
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
		view,
		app,
		type(text: string) {
			act(() => {
				const content = doc.ydoc.get("content", Y.XmlText);
				content.insert(content.length, text);
			});
		},
		ydoc: doc.ydoc,
		text: () => doc.ydoc.get("content", Y.XmlText).toString(),
		/** An element with a text of its own, as a formula or the name of a tab is stored. */
		embed(type: string, words: string, inline = false) {
			act(() => {
				const content = doc.ydoc.get("content", Y.XmlText);
				const element = new Y.XmlText();
				element.setAttribute("type", type);
				if (inline) element.setAttribute("neoInline", true as never);
				element.insert(0, words);
				content.insertEmbed(content.length, element);
			});
		},
		/** The tab is closed, reloaded or crashes: nothing of it runs any more. */
		kill() {
			provider.destroy();
			view.unmount();
			stopSenders();
		},
		/** The owner opens another page: the editor goes, the window stays. */
		leave() {
			provider.destroy();
			view.unmount();
		},
		state: () => view.result.current,
	};
}

const onServer = () => server.doc.get("content", Y.XmlText).toString();
const lose = () => {
	server.reachable = false;
	act(() => server.dropAll());
};
/** The network is back; what hung while it was not is given up, as a browser does. */
const comeBack = () => {
	server.reachable = true;
	act(() => server.dropAll());
};

describe("a page the access policy closed", () => {
	const closeByPolicy = () => {
		server.refuseWith = NOTES_CLOSE.FORBIDDEN;
		act(() => server.dropAll(NOTES_CLOSE.FORBIDDEN));
	};
	const allow = async () => {
		server.refuseWith = null;
		act(() => allowedMore());
		await wait();
	};

	it("is connected anew, with what was typed, once this network may do more", async () => {
		const tab = await open();
		tab.type("start ");
		await wait();
		closeByPolicy();
		tab.type("later");
		await wait(500);
		expect(tab.state().state).toBe("no-access");
		const closed = tab.state().doc;
		server.refuseWith = null;
		act(() => allowedMore());
		await wait(20);
		expect(tab.state().state).toBe("connecting");
		expect(tab.state().doc).not.toBe(closed);
		expect(tab.state().doc?.ydoc.get("content", Y.XmlText).toString()).toBe(
			"start later",
		);
	});

	it("is sent after the editor is gone, once this network may do more", async () => {
		const tab = await open();
		tab.type("start ");
		await wait();
		lose();
		tab.type("kept");
		await wait(500);
		tab.leave();
		server.refuseWith = NOTES_CLOSE.FORBIDDEN;
		comeBack();
		await wait();
		expect(onServer()).toBe("start ");
		await allow();
		expect(onServer()).toBe("start kept");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	const lookAgain = async () => {
		server.refuseWith = null;
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await wait();
	};

	it("is connected anew once the tab is looked at again", async () => {
		const stop = watchReturn();
		const tab = await open();
		tab.type("start ");
		await wait();
		closeByPolicy();
		await wait(500);
		expect(tab.state().state).toBe("no-access");
		await lookAgain();
		expect(tab.state().state).not.toBe("no-access");
		stop();
	});

	it("is sent after the editor is gone, once the tab is looked at again", async () => {
		const stop = watchReturn();
		const tab = await open();
		tab.type("start ");
		await wait();
		lose();
		tab.type("kept");
		await wait(500);
		tab.leave();
		server.refuseWith = NOTES_CLOSE.FORBIDDEN;
		comeBack();
		await wait();
		expect(onServer()).toBe("start ");
		await lookAgain();
		expect(onServer()).toBe("start kept");
		stop();
	});
});

describe("text typed without a connection", () => {
	it("is kept on the device and sent when the page is opened again", async () => {
		const tab = await open();
		tab.type("start ");
		await wait();
		lose();
		tab.type("typed offline");
		await wait(500);
		expect(unsentText(NOTE)).toContain("typed offline");
		tab.kill();
		expect(onServer()).toBe("start ");

		comeBack();
		const again = await open();
		await wait();
		expect(onServer()).toBe("start typed offline");
		expect(again.text()).toBe("start typed offline");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("merges with what others wrote meanwhile, and nothing is doubled", async () => {
		const tab = await open();
		tab.type("one. ");
		await wait();
		lose();
		tab.type("mine. ");
		await wait(500);
		tab.kill();
		server.doc.get("content", Y.XmlText).insert(0, "theirs. ");

		comeBack();
		const again = await open();
		await wait();
		again.kill();
		const third = await open();
		await wait();
		expect(onServer()).toBe("theirs. one. mine. ");
		expect(third.text()).toBe("theirs. one. mine. ");
	});

	it("keeps nothing once the server has it", async () => {
		const tab = await open();
		tab.type("online");
		await wait();
		expect(onServer()).toBe("online");
		expect(unsentRecords(NOTE)).toEqual([]);
		tab.type(" more");
		lose();
		comeBack();
		await wait();
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("is kept while the server has not said it holds it (a connection that died unnoticed, a refused change)", async () => {
		const tab = await open();
		await wait();
		// The server drops what this socket sends, as for view-only access.
		const real = server.receive.bind(server);
		vi.spyOn(server, "receive").mockImplementation((socket, data) => {
			// sync (0), update (2) and step 2 (1) are dropped; step 1 is answered
			if (data[0] === 0 && data[1] !== 0) return;
			real(socket, data);
		});
		tab.type("refused");
		await wait(20_000);
		expect(onServer()).toBe("");
		expect(unsentText(NOTE)).toContain("refused");
	});

	it("sends what was typed just before another page was opened", async () => {
		const tab = await open();
		tab.type("quick");
		tab.leave();
		await wait();
		expect(onServer()).toBe("quick");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("sends it once the connection is back, when another page was opened meanwhile", async () => {
		const tab = await open();
		lose();
		tab.type("left behind");
		tab.leave();
		await wait();
		comeBack();
		await wait();
		expect(onServer()).toBe("left behind");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("of two tabs is kept for both, neither over the other", async () => {
		const a = await open();
		const b = await open();
		lose();
		a.type("from A. ");
		b.type("from B. ");
		await wait(500);
		a.type("A again.");
		await wait(500);
		a.kill();
		b.kill();

		comeBack();
		await open();
		await wait();
		expect(onServer()).toContain("from A. ");
		expect(onServer()).toContain("from B. ");
		expect(onServer()).toContain("A again.");
		expect(unsentRecords(NOTE)).toEqual([]);
	});

	it("does not hold the window while it is safe on the device", async () => {
		const tab = await open();
		lose();
		tab.type("safe");
		await wait(500);
		expect(tab.state().unsent).toBe(true);
		expect(tab.state().onlyHere).toBe(false);
		expect(tab.app.held()).toBe(false);
	});

	it("says it is only in this tab when the device will not store it, and holds the window", async () => {
		const tab = await open();
		lose();
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
		tab.type("only here");
		await wait(500);
		expect(tab.state().onlyHere).toBe(true);
		expect(tab.app.held()).toBe(true);
	});

	it("is left alone by who may only look: not applied, not sent, not dropped", async () => {
		const tab = await open();
		lose();
		tab.type("from before");
		await wait(500);
		tab.kill();
		comeBack();
		const viewer = await open(server, { readOnly: true });
		await wait();
		expect(viewer.text()).toBe("");
		expect(onServer()).toBe("");
		expect(unsentText(NOTE)).toContain("from before");
	});

	it("is not applied again when the server refused it as too large", async () => {
		const tab = await open();
		lose();
		tab.type("enormous");
		await wait(500);
		server.refuseWith = NOTES_CLOSE.TOO_BIG;
		comeBack();
		await wait();
		tab.kill();
		server.refuseWith = null;
		const again = await open();
		await wait();
		expect(again.text()).toBe("");
		expect(unsentText(NOTE)).toContain("enormous");
		expect(unsentRecords(NOTE).every((r) => r.refused)).toBe(true);
	});

	it("writes nothing for a page that was only opened", async () => {
		server.doc.get("content", Y.XmlText).insert(0, "old page");
		const tab = await open();
		await wait();
		lose();
		await wait();
		expect(localStorage.length).toBe(0);
		tab.kill();
	});
});

describe("text of drawn things typed without a connection", () => {
	it("is in the words that are kept: a formula's source and a tab's name", async () => {
		const tab = await open();
		await wait();
		lose();
		tab.embed("equation", "a^2+b^2");
		tab.embed("tab_title", "build-vm");
		await wait(500);
		expect(unsentText(NOTE)).toContain("a^2+b^2");
		expect(unsentText(NOTE)).toContain("build-vm");
	});

	it("has a mention put in offline as its name, without an id", async () => {
		const tab = await open();
		await wait();
		lose();
		tab.type("see ");
		tab.embed("mention", "build-vm", true);
		tab.type(" now");
		await wait(500);
		expect(unsentText(NOTE)).toContain("see build-vm now");
	});
});

describe("typed offline into a tab that was moved meanwhile", () => {
	it("is not lost: the words are kept and offered", async () => {
		const shared = server.doc.get("content", Y.XmlText);
		fill(shared, [
			tabs(tab("one", p(t("in one"))), tab("two", p(t("in two")))),
		]);
		const first = await open();
		await wait();
		const inside = (content: Y.XmlText, ...path: number[]) => {
			let at = content;
			for (const i of path)
				at = (at.toDelta() as { insert: Y.XmlText }[])[i]?.insert as Y.XmlText;
			return at;
		};
		lose();
		act(() =>
			inside(first.ydoc.get("content", Y.XmlText), 0, 0, 1).insert(
				0,
				"typed offline ",
			),
		);
		await wait(500);
		// The other device moves the tab: it is taken out and put in again.
		const block = inside(shared, 0);
		const moved = inside(block, 0).clone();
		server.doc.transact(() => {
			block.delete(0, 1);
			block.insertEmbed(1, moved);
		});
		first.kill();

		comeBack();
		const again = await open();
		await wait();
		expect(JSON.stringify(readYjs(shared))).not.toContain("typed offline");
		expect(unsentText(NOTE)).toContain("typed offline");
		again.kill();
	});
});
