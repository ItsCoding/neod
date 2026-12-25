// A full storage, a neod that was replaced under an old tab, text typed before it was known which neod this is, a
// server that refuses the connection, and a page where one write of the copy takes long.
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { drafts, forgetWindow, writeDraft } from "../db/drafts";
import type { Backoff, SocketLike } from "./collab";
import {
	createKeeper,
	currentPlace,
	onlyInWindow,
	sendKept,
	setPlace,
	stopSenders,
	unsentRecords,
} from "./unsent";

const NOTE = "n00000000001";
const FAST: Backoff = { initialMs: 100, maxMs: 500, jitter: 0 };

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	setPlace(undefined);
});
afterEach(() => {
	stopSenders();
	forgetWindow();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function typed(words: string) {
	const doc = new Y.Doc();
	const block = new Y.XmlText();
	block.insert(0, words);
	const keeper = createKeeper(doc, NOTE);
	doc.on("update", () => keeper.typed());
	doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText).insertEmbed(0, block);
	return { keeper, block };
}

describe("marking another tab's copy where nothing can be stored", () => {
	it("is left: it never hides what that tab writes next", () => {
		const key = `neo.notes.unsent.${NOTE}.other`;
		const copy = (text: string) =>
			JSON.stringify({
				v: 2,
				base: [[1, 99]],
				update: "AAA=",
				text,
				at: 1,
			});
		localStorage.setItem(key, copy("older"));
		const keeper = createKeeper(new Y.Doc(), NOTE);
		keeper.serverHas(new Map(), true);
		const full = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(() => {
				throw new DOMException("full", "QuotaExceededError");
			});
		keeper.load();
		full.mockRestore();
		expect(onlyInWindow()).toBe(false);
		localStorage.setItem(key, copy("newer"));
		expect(unsentRecords(NOTE).map((r) => r.text)).toEqual(["newer"]);
	});
});

describe("which neod an open tab belongs to", () => {
	it("stays the one it heard first", () => {
		setPlace("neod-one");
		setPlace("neod-two");
		expect(currentPlace()).toBe("neod-one");
	});

	it("is put on what this window kept before it was known", () => {
		localStorage.setItem(
			`neo.notes.unsent.${NOTE}.before`,
			JSON.stringify({ v: 2, base: [], update: "AAA=", text: "old", at: 1 }),
		);
		typed("mine").keeper.flush();
		writeDraft("entry1", "my draft", "db1", "a");
		setPlace("neod-one");
		expect(unsentRecords(NOTE).map((r) => [r.text, r.place ?? "none"])).toEqual(
			[
				["old", "none"],
				["mine", "neod-one"],
			],
		);
		expect(drafts().map((d) => d.place)).toEqual(["neod-one"]);
	});
});

describe("a server that refuses the connection", () => {
	it("is not asked for ever by the sender of a closed page", async () => {
		typed("left over").keeper.flush();
		let sockets = 0;
		sendKept(NOTE, {
			backoff: FAST,
			createSocket: () => {
				sockets++;
				const socket: SocketLike = {
					binaryType: "",
					readyState: 0,
					onopen: null,
					onmessage: null,
					onclose: null,
					onerror: null,
					send: () => {},
					close: () => {},
				};
				setTimeout(() => socket.onclose?.({ code: 1006 }), 5);
				return socket;
			},
		});
		await vi.advanceTimersByTimeAsync(600_000);
		const asked = sockets;
		await vi.advanceTimersByTimeAsync(600_000);
		expect(sockets).toBe(asked);
		expect(asked).toBeGreaterThan(5);
		expect(asked).toBeLessThan(50);
		expect(unsentRecords(NOTE)).toHaveLength(1);
	});
});

describe("a copy that is slow to write", () => {
	it("is written less often, and as before once it is quick again", async () => {
		let now = 0;
		let takes = 100;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const real = Storage.prototype.setItem;
		let writes = 0;
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
			this: Storage,
			key,
			value,
		) {
			writes++;
			now += takes;
			real.call(this, key, value);
		});
		const { block } = typed("a");
		expect(writes).toBe(1);
		block.insert(0, "b");
		await vi.advanceTimersByTimeAsync(600);
		expect(writes).toBe(1);
		takes = 0;
		await vi.advanceTimersByTimeAsync(600);
		expect(writes).toBe(2);
		block.insert(0, "c");
		await vi.advanceTimersByTimeAsync(300);
		expect(writes).toBe(3);
	});
});
