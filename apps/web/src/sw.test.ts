import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// public/sw.js is a plain script. It is run here with a fake `self`; the handlers it defines are handed back for the tests.
const source = readFileSync(
	resolve(import.meta.dirname, "..", "public", "sw.js"),
	"utf8",
);

type Put = (key: string, value: unknown) => Promise<void>;
interface Loaded {
	listeners: Map<string, (event: unknown) => void>;
	handleShare: (request: Request, put?: Put) => Promise<Response>;
	onFetch: (event: unknown, put?: Put) => void;
}

function load(): Loaded {
	const listeners = new Map<string, (event: unknown) => void>();
	const self = {
		addEventListener: (type: string, fn: (event: unknown) => void) =>
			listeners.set(type, fn),
		skipWaiting: vi.fn(),
		clients: { claim: vi.fn() },
	};
	const make = new Function(
		"self",
		"indexedDB",
		`${source}\nreturn { handleShare, onFetch };`,
	);
	return { listeners, ...make(self, undefined) };
}

const share = (fields: Record<string, string>, files: File[] = []) => {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) form.set(k, v);
	for (const f of files) form.append("files", f);
	// jsdom has its own FormData and File, which a real Request would not take: the worker only needs `url` and `formData()`.
	return {
		method: "POST",
		url: "https://neo.test/drop/share",
		formData: async () => form,
	} as unknown as Request;
};

describe("sw.js", () => {
	it("keeps a share (files as blobs, text, link) under a random key and redirects to Drop with it", async () => {
		const { handleShare } = load();
		const put = vi.fn<Put>(async () => {});
		const res = await handleShare(
			share({ title: "T", text: "see this", url: "https://x.test/a" }, [
				new File(["hello"], "a.txt", { type: "text/plain" }),
			]),
			put,
		);
		expect(res.status).toBe(303);
		const location = new URL(res.headers.get("location") ?? "");
		expect(location.origin).toBe("https://neo.test");
		expect(location.pathname).toBe("/desktop");
		expect(location.searchParams.get("open")).toBe("/drop");
		const key = location.searchParams.get("share") ?? "";
		expect(key).toMatch(/^[0-9a-f]{32}$/);
		expect(put).toHaveBeenCalledTimes(1);
		const [storedKey, entry] = put.mock.calls[0] as [
			string,
			{
				title: string;
				text: string;
				url: string;
				files: { name: string; type: string; blob: Blob }[];
			},
		];
		expect(storedKey).toBe(key);
		expect(entry).toMatchObject({
			title: "T",
			text: "see this",
			url: "https://x.test/a",
		});
		expect(entry.files).toHaveLength(1);
		expect(entry.files[0]).toMatchObject({ name: "a.txt", type: "text/plain" });
		expect(await entry.files[0]?.blob.text()).toBe("hello");
	});

	it("uses a new key for every share", async () => {
		const { handleShare } = load();
		const put = vi.fn<Put>(async () => {});
		await handleShare(share({ text: "a" }), put);
		await handleShare(share({ text: "b" }), put);
		expect(put.mock.calls[0]?.[0]).not.toBe(put.mock.calls[1]?.[0]);
	});

	it("answers only POST /drop/share and leaves every other request alone", () => {
		const { onFetch } = load();
		const respondWith = vi.fn();
		const call = (method: string, url: string) =>
			onFetch(
				{
					request: { method, url, formData: async () => new FormData() },
					respondWith,
				},
				async () => {},
			);
		call("GET", "https://neo.test/drop/share");
		call("POST", "https://neo.test/trpc/auth.login");
		call("POST", "https://neo.test/api/drop/upload/begin");
		call("GET", "https://neo.test/");
		expect(respondWith).not.toHaveBeenCalled();
		call("POST", "https://neo.test/drop/share");
		expect(respondWith).toHaveBeenCalledTimes(1);
	});

	it("is registered for fetch, install, activate and the push events (B7), and caches nothing", () => {
		const { listeners } = load();
		expect([...listeners.keys()].sort()).toEqual([
			"activate",
			"fetch",
			"install",
			"notificationclick",
			"push",
		]);
		expect(source).not.toMatch(/\bcaches\s*\./);
	});
});
