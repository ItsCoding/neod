import { CLIPBOARD_MAX_ENTRIES } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	ClipboardStore,
	DUPLICATE_WINDOW_MS,
	MAX_HISTORY_BYTES,
	RATE_LIMIT_COUNT,
	RATE_LIMIT_WINDOW_MS,
} from "./clipboard.js";

const ESC = "\x1b";
const osc = (text: string) =>
	Buffer.from(
		`${ESC}]52;c;${Buffer.from(text).toString("base64")}\x07`,
		"latin1",
	);

function setup() {
	let now = 1_000_000;
	const store = new ClipboardStore(() => now);
	const events: string[] = [];
	store.events.on("entry", (e) =>
		events.push(`entry ${e.sessionId} ${e.entry.id}`),
	);
	store.events.on("cleared", (e) => events.push(`cleared ${e.sessionId}`));
	return {
		store,
		events,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("history", () => {
	test("starts empty", () => {
		expect(setup().store.history("s1")).toEqual({ entries: [], dropped: 0 });
	});

	test("an entry has an id, the time, the text and its UTF-8 size", () => {
		const { store } = setup();
		store.add("s1", "grüße");
		expect(store.history("s1").entries).toEqual([
			{
				id: 1,
				at: 1_000_000,
				bytes: Buffer.byteLength("grüße"),
				text: "grüße",
			},
		]);
	});

	test("keeps the last 50, oldest first, with ids that keep counting", () => {
		const { store, advance } = setup();
		for (let i = 1; i <= 60; i++) {
			store.add("s1", `copy ${i}`);
			advance(1000);
		}
		const { entries } = store.history("s1");
		expect(entries).toHaveLength(CLIPBOARD_MAX_ENTRIES);
		expect(entries[0]?.text).toBe("copy 11");
		expect(entries.at(-1)?.text).toBe("copy 60");
		expect(entries.map((e) => e.id)).toEqual(
			Array.from({ length: 50 }, (_, i) => i + 11),
		);
	});

	test("sessions are separate", () => {
		const { store } = setup();
		store.add("s1", "one");
		store.add("s2", "two");
		expect(store.history("s1").entries.map((e) => e.text)).toEqual(["one"]);
		expect(store.history("s2").entries.map((e) => e.text)).toEqual(["two"]);
	});

	test("an empty copy is not an entry", () => {
		const { store } = setup();
		expect(store.add("s1", "")).toBe("ignored");
		expect(store.history("s1").entries).toEqual([]);
	});

	test("the history is capped in total size, the newest entry always stays", () => {
		const { store, advance } = setup();
		const big = "x".repeat(200 * 1024);
		for (let i = 0; i < 20; i++) {
			store.add("s1", `${i}${big}`);
			advance(2000);
		}
		const { entries } = store.history("s1");
		const total = entries.reduce((n, e) => n + e.bytes, 0);
		expect(total).toBeLessThanOrEqual(MAX_HISTORY_BYTES);
		expect(entries.at(-1)?.text.startsWith("19")).toBe(true);
		expect(entries.length).toBeLessThan(20);
	});
});

describe("dedupe", () => {
	const A = {};
	const B = {};

	test("the same copy seen by two streams at the same moment counts once, silently", () => {
		const { store, events, advance } = setup();
		expect(store.add("s1", "same", A)).toBe("added");
		advance(30);
		expect(store.add("s1", "same", B)).toBe("duplicate");
		expect(store.history("s1")).toMatchObject({ dropped: 0 });
		expect(store.history("s1").entries).toHaveLength(1);
		expect(events).toEqual(["entry s1 1"]);
	});

	test("a genuine second copy of the same text is announced again, as one entry that moves to the new time", () => {
		const { store, events, advance } = setup();
		expect(store.add("s1", "same", A)).toBe("added");
		advance(60_000);
		// The owner copied something else on their laptop meanwhile: the controller must write the clipboard again.
		expect(store.add("s1", "same", A)).toBe("repeated");
		expect(events).toEqual(["entry s1 1", "entry s1 1"]);
		const { entries } = store.history("s1");
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ id: 1, at: 1_060_000, text: "same" });
	});

	test("a repeat from the same stream right away is a second copy too; from another stream after the window it is", () => {
		const { store, events, advance } = setup();
		store.add("s1", "same", A);
		advance(100);
		expect(store.add("s1", "same", A)).toBe("repeated");
		advance(DUPLICATE_WINDOW_MS + 1);
		expect(store.add("s1", "same", B)).toBe("repeated");
		expect(events).toHaveLength(3);
	});

	test("every other stream's report of a repeated copy is a duplicate again", () => {
		const { store, events, advance } = setup();
		store.add("s1", "same", A);
		advance(60_000);
		expect(store.add("s1", "same", A)).toBe("repeated");
		advance(20);
		expect(store.add("s1", "same", B)).toBe("duplicate");
		expect(events).toHaveLength(2);
	});

	test("a repeat counts against the rate limit, a duplicate does not", () => {
		const { store } = setup();
		for (let i = 0; i < RATE_LIMIT_COUNT; i++) store.add("s1", "same", A);
		expect(store.add("s1", "same", A)).toBe("rate-limited");
		expect(store.add("s1", "same", B)).toBe("duplicate");
		expect(store.history("s1").dropped).toBe(1);
	});

	test("the same text after another one is a new entry", () => {
		const { store } = setup();
		store.add("s1", "a");
		store.add("s1", "b");
		store.add("s1", "a");
		expect(store.history("s1").entries.map((e) => e.text)).toEqual([
			"a",
			"b",
			"a",
		]);
	});

	test("duplicates do not use up the rate limit", () => {
		const { store } = setup();
		store.add("s1", "same", A);
		for (let i = 0; i < 100; i++) store.add("s1", "same", B);
		expect(store.history("s1").dropped).toBe(0);
	});
});

describe("rate limit", () => {
	test("at most 20 entries per 10 s per session; the rest are dropped and counted", () => {
		const { store, advance } = setup();
		const results: string[] = [];
		for (let i = 0; i < 30; i++) {
			results.push(store.add("s1", `copy ${i}`));
			advance(100);
		}
		expect(results.filter((r) => r === "added")).toHaveLength(RATE_LIMIT_COUNT);
		expect(results.filter((r) => r === "rate-limited")).toHaveLength(10);
		expect(store.history("s1").dropped).toBe(10);
		expect(store.history("s1").entries).toHaveLength(RATE_LIMIT_COUNT);
	});

	test("the window slides", () => {
		const { store, advance } = setup();
		for (let i = 0; i < RATE_LIMIT_COUNT; i++) store.add("s1", `a${i}`);
		expect(store.add("s1", "blocked")).toBe("rate-limited");
		advance(RATE_LIMIT_WINDOW_MS + 1);
		expect(store.add("s1", "again")).toBe("added");
	});

	test("another session has its own budget", () => {
		const { store } = setup();
		for (let i = 0; i < RATE_LIMIT_COUNT; i++) store.add("s1", `a${i}`);
		expect(store.add("s2", "fine")).toBe("added");
	});
});

describe("events and lifetime", () => {
	test("an entry is announced to listeners, a duplicate or rejected one is not", () => {
		const { store, events } = setup();
		store.add("s1", "x", {});
		store.add("s1", "x", {});
		store.add("s1", "");
		expect(events).toEqual(["entry s1 1"]);
	});

	test("clear empties the history, resets the dropped count and announces it", () => {
		const { store, events } = setup();
		store.add("s1", "x");
		store.clear("s1");
		expect(store.history("s1")).toEqual({ entries: [], dropped: 0 });
		expect(events).toEqual(["entry s1 1", "cleared s1"]);
		// Ids never go back: a client that kept entry 1 cannot confuse it with a later one.
		store.add("s1", "y");
		expect(store.history("s1").entries[0]?.id).toBe(2);
	});

	test("clearing an empty history says nothing", () => {
		const { store, events } = setup();
		store.clear("s1");
		expect(events).toEqual([]);
	});

	test("drop forgets the session without a trace", () => {
		const { store } = setup();
		store.add("s1", "secret");
		store.drop("s1");
		expect(store.history("s1")).toEqual({ entries: [], dropped: 0 });
		store.add("s1", "new");
		expect(store.history("s1").entries[0]?.id).toBe(1);
	});
});

describe("tap", () => {
	test("feeds a stream's copies into the session's history", () => {
		const { store } = setup();
		const tap = store.tap("s1");
		const bytes = Buffer.concat([
			Buffer.from("hello\r\n"),
			osc("copied"),
			Buffer.from("bye"),
		]);
		tap(bytes.subarray(0, 12));
		tap(bytes.subarray(12));
		expect(store.history("s1").entries.map((e) => e.text)).toEqual(["copied"]);
	});

	test("a read query is neither stored nor answered", () => {
		const { store } = setup();
		const tap = store.tap("s1");
		tap(Buffer.from(`${ESC}]52;c;?\x07`));
		expect(store.history("s1")).toEqual({ entries: [], dropped: 0 });
	});

	test("an oversize copy counts as dropped", () => {
		const { store } = setup();
		store.tap("s1")(osc("x".repeat(300 * 1024)));
		expect(store.history("s1")).toEqual({ entries: [], dropped: 1 });
	});

	test("malformed sequences are ignored without counting", () => {
		const { store } = setup();
		store.tap("s1")(Buffer.from(`${ESC}]52;c;!!!!\x07`));
		expect(store.history("s1")).toEqual({ entries: [], dropped: 0 });
	});

	test("two streams of the same session (two devices) dedupe each other", () => {
		const { store } = setup();
		const a = store.tap("s1");
		const b = store.tap("s1");
		a(osc("once"));
		b(osc("once"));
		expect(store.history("s1").entries).toHaveLength(1);
	});

	test("the same text copied again later in one stream is announced again", () => {
		const { store, events, advance } = setup();
		const tap = store.tap("s1");
		tap(osc("X"));
		advance(30_000);
		tap(osc("X"));
		expect(events).toEqual(["entry s1 1", "entry s1 1"]);
		expect(store.history("s1").entries).toHaveLength(1);
	});
});

describe("what is stored is what was sent", () => {
	test("two copies close together are both kept, each to its last character", () => {
		const { store } = setup();
		const tap = store.tap("s1");
		const both = Buffer.concat([osc("first line \n"), osc("second😀")]);
		tap(both.subarray(0, 9));
		tap(both.subarray(9));
		expect(store.history("s1").entries.map((e) => [e.text, e.bytes])).toEqual([
			["first line \n", 12],
			["second😀", 10],
		]);
	});
});

describe("sessions the registry does not know", () => {
	test("nothing is kept for an unknown or ended session", () => {
		const running = new Set(["s1"]);
		const store = new ClipboardStore(Date.now, (id) => running.has(id));
		expect(store.add("s1", "ok")).toBe("added");
		expect(store.add("gone", "x")).toBe("ignored");
		store.tap("gone")(osc("y"));
		store.tap("gone")(osc("x".repeat(300 * 1024)));
		expect(store.history("gone")).toEqual({ entries: [], dropped: 0 });
		running.delete("s1");
		expect(store.add("s1", "late")).toBe("ignored");
	});
});
