// What the page says about text neod has not confirmed: changes that are dropped (view only now), and a connection that
// is dead without being closed.
import { act, cleanup, render, screen } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { Backoff, LiveState } from "./collab";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";
import { setPlace, stopSenders, takesNoChanges, unsentRecords } from "./unsent";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 20, maxMs: 50, jitter: 0 };

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	installEditorDom();
	localStorage.clear();
	setPlace("neod-one");
});
afterEach(() => {
	cleanup();
	stopSenders();
	setPlace(undefined);
	vi.useRealTimers();
});

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open() {
	const server = new FakeNotesServer();
	const block = new Y.XmlText();
	block.setAttribute("type", "p");
	block.setAttribute("id", "line0");
	block.insert(0, "first");
	server.doc.get("content", Y.XmlText).insertEmbed(0, block);
	const states: LiveState[] = [];
	let editor!: PlateEditor;
	render(
		<NoteEditor
			backoff={FAST}
			createSocket={server.createSocket}
			noteId={NOTE}
			onEditorReady={(ready) => {
				editor = ready;
			}}
			onLive={(state) => states.push(state)}
		/>,
	);
	await wait(2_000);
	expect(editor).toBeTruthy();
	return {
		server,
		states,
		type(text: string) {
			act(() => {
				editor.tf.insertText(text, { at: editor.api.end([0]) });
				(
					editor as unknown as { flushLocalChanges(): void }
				).flushLocalChanges();
			});
		},
		erase() {
			act(() => {
				editor.tf.delete({ at: editor.api.end([0]), reverse: true });
				(
					editor as unknown as { flushLocalChanges(): void }
				).flushLocalChanges();
			});
		},
		editable: () =>
			document
				.querySelector("[data-slate-editor]")
				?.getAttribute("contenteditable"),
		onServer: () => block.toString(),
	};
}

describe("changes neod does not take", () => {
	it("makes the page read only with the reason, keeps the text, and sends it when the page may be changed again", async () => {
		const page = await open();
		page.server.viewOnly = true;
		page.type(" typed");
		await wait(500);
		expect(page.editable()).toBe("false");
		expect(screen.getByText(/neod does not take changes/)).toBeTruthy();
		expect(page.states.at(-1)).toBe("unconfirmed");
		expect(takesNoChanges(NOTE)).toBe(true);
		expect(unsentRecords(NOTE).map((r) => r.text.trim())).toEqual(["typed"]);
		expect(page.onServer()).toBe("first");
		// long after: still kept, still said
		await wait(120_000);
		expect(page.states.at(-1)).toBe("unconfirmed");
		expect(unsentRecords(NOTE)).toHaveLength(1);
		page.server.viewOnly = false;
		await wait(60_000);
		expect(page.onServer()).toBe("first typed");
		expect(page.editable()).toBe("true");
		expect(screen.queryByText(/neod does not take changes/)).toBeNull();
		expect(page.states.at(-1)).toBe("synced");
		expect(takesNoChanges(NOTE)).toBe(false);
		expect(unsentRecords(NOTE)).toEqual([]);
	});
});

describe("a connection that is dead and not closed", () => {
	it('says "not confirmed" after some seconds and is made anew', async () => {
		const page = await open();
		page.server.silence();
		page.type(" typed");
		await wait(4_000);
		expect(page.states.at(-1)).toBe("synced");
		await wait(1_500);
		expect(page.states.at(-1)).toBe("unconfirmed");
		await wait(15_000);
		expect(page.onServer()).toBe("first typed");
		expect(page.states.at(-1)).toBe("synced");
	});

	it("says so also while the typing goes on", async () => {
		const page = await open();
		page.server.silence();
		for (let i = 0; i < 12; i++) {
			page.type("a");
			await wait(500);
		}
		expect(page.states).toContain("unconfirmed");
	});

	it("is not given up while something large is still going out", async () => {
		const page = await open();
		page.server.silence();
		const socket = page.server.sockets[0];
		if (!socket) throw new Error("no socket");
		socket.bufferedAmount = 4_000_000;
		const sending = setInterval(() => {
			socket.bufferedAmount -= 50_000;
		}, 500);
		page.type(" typed");
		await wait(30_000);
		expect(page.server.sockets).toContain(socket);
		// and now it is stuck
		clearInterval(sending);
		await wait(20_000);
		expect(page.server.sockets).not.toContain(socket);
	});

	it("is waited for ever longer on a line that is only very slow", async () => {
		const page = await open();
		page.server.latency = 20_000;
		page.type(" typed");
		await wait(180_000);
		const socket = page.server.sockets[0];
		expect(page.states.at(-1)).toBe("synced");
		expect(unsentRecords(NOTE)).toEqual([]);
		await wait(120_000);
		expect(page.server.sockets).toEqual([socket]);
		// and once it has confirmed, a dead one is given up as soon as before
		page.server.latency = 0;
		page.type(" more");
		await wait(5_000);
		page.server.silence();
		page.type("!");
		await wait(15_000);
		expect(page.server.sockets).not.toContain(socket);
	});

	it("is tried at once when the computer wakes up, with nothing typed", async () => {
		const page = await open();
		page.server.silence();
		const dead = page.server.sockets[0];
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await wait(5_000);
		expect(page.server.sockets).not.toContain(dead);
		expect(page.states.at(-1)).toBe("synced");
	});
});

describe("a deletion alone", () => {
	it('that the server does not take says "not confirmed" too', async () => {
		const page = await open();
		page.server.swallow = true;
		page.erase();
		await wait(6_000);
		expect(page.states.at(-1)).toBe("unconfirmed");
		expect(page.onServer()).toBe("first");
	});

	it("that it takes is confirmed", async () => {
		const page = await open();
		page.states.length = 0;
		page.erase();
		await wait(20_000);
		expect(page.states.filter((s) => s !== "synced")).toEqual([]);
		expect(page.onServer()).toBe("firs");
		expect(unsentRecords(NOTE)).toEqual([]);
	});
});

describe("ordinary typing", () => {
	it("never shows anything but synced, and keeps its connection", async () => {
		const page = await open();
		const socket = page.server.sockets[0];
		page.states.length = 0;
		for (let i = 0; i < 60; i++) {
			page.type("a");
			await wait(i % 20 === 19 ? 8_000 : 250);
		}
		await wait(60_000);
		expect(page.states.filter((s) => s !== "synced")).toEqual([]);
		expect(page.server.sockets).toEqual([socket]);
	});
});
