import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// public/sw.js is a plain script; run here with a fake `self`. This file tests its push and notification-click part.
const source = readFileSync(
	resolve(import.meta.dirname, "..", "public", "sw.js"),
	"utf8",
);

interface Client {
	url: string;
	focus: () => Promise<Client>;
	navigate: (url: string) => Promise<unknown>;
}

function load(windows: Client[] = []) {
	const listeners = new Map<string, (event: unknown) => void>();
	const shown: { title: string; options: Record<string, unknown> }[] = [];
	const opened: string[] = [];
	const self = {
		location: { origin: "https://neo.example" },
		addEventListener: (type: string, fn: (event: unknown) => void) =>
			listeners.set(type, fn),
		skipWaiting: vi.fn(),
		clients: {
			claim: vi.fn(),
			matchAll: vi.fn(async () => windows),
			openWindow: vi.fn(async (url: string) => void opened.push(url)),
		},
		registration: {
			showNotification: vi.fn(
				async (title: string, options: Record<string, unknown>) => {
					shown.push({ title, options });
				},
			),
		},
	};
	const make = new Function(
		"self",
		"indexedDB",
		`${source}\nreturn { safeTarget, notificationOf };`,
	);
	return { listeners, shown, opened, self, ...make(self, undefined) } as {
		listeners: Map<string, (event: unknown) => void>;
		shown: typeof shown;
		opened: string[];
		self: typeof self;
		safeTarget: (href: unknown, origin: string) => string;
		notificationOf: (data: unknown) => {
			title: string;
			options: { body: string; tag?: string; data: { href: string } };
		};
	};
}

const pushEvent = (payload: unknown, raw = false) => {
	const waits: Promise<unknown>[] = [];
	return {
		waits,
		event: {
			data: {
				json: () => {
					if (raw) throw new Error("not json");
					return payload;
				},
			},
			waitUntil: (p: Promise<unknown>) => waits.push(p),
		},
	};
};

describe("sw.js push", () => {
	it("is heard again when a reminder of a to-do replaces one, and no other message is", () => {
		const sw = load();
		const of = (tag?: string) =>
			sw.notificationOf({ json: () => ({ title: "x", tag }) }).options as {
				renotify?: boolean;
			};
		expect(of("notes.reminder:db:entry").renotify).toBe(true);
		expect(of("backup.failed:stack-1").renotify).toBeUndefined();
		expect(of().renotify).toBeUndefined();
	});

	it("shows the title, text and tag of a message, with its path as the click target", async () => {
		const sw = load();
		const { event, waits } = pushEvent({
			title: "The backup of Photos failed",
			body: "It did not finish.",
			tag: "backup.failed:stack-1",
			href: "/backups/item/stack-1",
		});
		sw.listeners.get("push")?.(event);
		await Promise.all(waits);
		expect(sw.shown).toHaveLength(1);
		expect(sw.shown[0]?.title).toBe("The backup of Photos failed");
		expect(sw.shown[0]?.options).toMatchObject({
			body: "It did not finish.",
			tag: "backup.failed:stack-1",
			data: { href: "/backups/item/stack-1" },
		});
	});

	it("a message that is not JSON, or has no fields, still shows a plain notice", async () => {
		const sw = load();
		for (const [payload, raw] of [
			[null, true],
			[{}, false],
			["text", false],
		] as const) {
			const { event, waits } = pushEvent(payload, raw);
			sw.listeners.get("push")?.(event);
			await Promise.all(waits);
		}
		expect(sw.shown.map((s) => s.title)).toEqual(["neod", "neod", "neod"]);
		expect(
			sw.shown.every(
				(s) => (s.options as { data: { href: string } }).data.href === "/",
			),
		).toBe(true);
	});

	it("clips what is shown", () => {
		const sw = load();
		const n = sw.notificationOf({
			json: () => ({
				title: "t".repeat(500),
				body: "b".repeat(2000),
				tag: "g".repeat(500),
			}),
		});
		expect(n.title).toHaveLength(150);
		expect(n.options.body).toHaveLength(300);
		expect(n.options.tag).toHaveLength(100);
	});
});

describe("sw.js notification click", () => {
	const origin = "https://neo.example";
	it("only same-origin paths are targets; everything else is the start page", () => {
		const { safeTarget } = load();
		expect(safeTarget("/backups/item/a?tab=runs", origin)).toBe(
			"/backups/item/a?tab=runs",
		);
		expect(safeTarget("/", origin)).toBe("/");
		for (const bad of [
			"https://evil.example/x",
			"//evil.example/x",
			"/\\evil.example",
			"/\\/evil.example",
			"javascript:alert(1)",
			"backups/item/a",
			"/a\nb",
			"/a\u0000b",
			"/ok\r\nLocation: x",
			"",
			42,
			null,
			undefined,
			`/${"a".repeat(400)}`,
		])
			expect(safeTarget(bad, origin), String(bad)).toBe("/");
	});

	const click = (sw: ReturnType<typeof load>, href: unknown) => {
		const waits: Promise<unknown>[] = [];
		const close = vi.fn();
		sw.listeners.get("notificationclick")?.({
			notification: { data: { href }, close },
			waitUntil: (p: Promise<unknown>) => waits.push(p),
		});
		return { waits, close };
	};

	it("opens a new window on the path when none is open, and closes the notification", async () => {
		const sw = load();
		const { waits, close } = click(sw, "/backups/item/a");
		await Promise.all(waits);
		expect(close).toHaveBeenCalled();
		expect(sw.opened).toEqual(["https://neo.example/backups/item/a"]);
	});

	it("an off-origin target in the data is never opened", async () => {
		const sw = load();
		const { waits } = click(sw, "https://evil.example/phish");
		await Promise.all(waits);
		expect(sw.opened).toEqual(["https://neo.example/"]);
	});

	it("focuses and drives an open window of the panel instead of opening another", async () => {
		const navigate = vi.fn(async () => undefined);
		const client: Client = {
			url: "https://neo.example/desktop",
			focus: async () => client,
			navigate,
		};
		const sw = load([client]);
		const { waits } = click(sw, "/backups");
		await Promise.all(waits);
		expect(navigate).toHaveBeenCalledWith("https://neo.example/backups");
		expect(sw.opened).toEqual([]);
	});

	it("a window of another origin is left alone", async () => {
		const other: Client = {
			url: "https://other.example/",
			focus: vi.fn(async () => other),
			navigate: vi.fn(async () => undefined),
		};
		const sw = load([other]);
		const { waits } = click(sw, "/backups");
		await Promise.all(waits);
		expect(other.navigate).not.toHaveBeenCalled();
		expect(sw.opened).toEqual(["https://neo.example/backups"]);
	});

	it("tells open windows of a waiting browser instead of loading them again", async () => {
		const windowAt = (url: string) => {
			const client = {
				url,
				focus: vi.fn(async (): Promise<Client> => client),
				navigate: vi.fn(async () => undefined),
				postMessage: vi.fn(),
			};
			return client;
		};
		const first = windowAt("https://neo.example/desktop");
		const second = windowAt("https://neo.example/terminal");
		const other = windowAt("https://other.example/");
		const sw = load([other, first, second]);
		const { waits } = click(sw, "/?approve=abc-1");
		await Promise.all(waits);
		for (const client of [first, second])
			expect(client.postMessage).toHaveBeenCalledWith({
				type: "neod:approve",
				id: "abc-1",
			});
		expect(first.focus).toHaveBeenCalled();
		// what is open in the window stays
		expect(first.navigate).not.toHaveBeenCalled();
		expect(other.postMessage).not.toHaveBeenCalled();
		expect(sw.opened).toEqual([]);
	});

	it("opens the panel on the waiting browser where no window is open", async () => {
		const sw = load();
		const { waits } = click(sw, "/?approve=abc-1");
		await Promise.all(waits);
		expect(sw.opened).toEqual(["https://neo.example/?approve=abc-1"]);
	});

	it("a notification without data opens the start page", async () => {
		const sw = load();
		const waits: Promise<unknown>[] = [];
		sw.listeners.get("notificationclick")?.({
			notification: { close: vi.fn() },
			waitUntil: (p: Promise<unknown>) => waits.push(p),
		});
		await Promise.all(waits);
		expect(sw.opened).toEqual(["https://neo.example/"]);
	});
});
