import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText as copyFromTerminal } from "@/features/terminal/clipboard";
import { forgetCopy, recallCopy, rememberCopy } from "./copied-pictures";
import { copyText } from "./hooks";
import { persistQueries } from "./persist";
import { meQueryKey } from "./session";

afterEach(() => forgetCopy());

describe("the last copy with pictures", () => {
	it("is found again by its exact text, whatever the line endings", () => {
		rememberCopy("a\n[Image: x]", "<b>1</b>");
		expect(recallCopy("a\r\n[Image: x]")).toBe("<b>1</b>");
		expect(recallCopy("a\n[Image: x]\n")).toBeNull();
		expect(recallCopy("[Image: x]")).toBeNull();
	});

	it("is one copy only", () => {
		rememberCopy("one", "1");
		rememberCopy("two", "2");
		expect(recallCopy("one")).toBeNull();
		expect(recallCopy("two")).toBe("2");
	});

	it.each(["copy", "cut"])("is dropped by the next %s in the page", (type) => {
		rememberCopy("one", "1");
		document.body.dispatchEvent(new Event(type, { bubbles: true }));
		expect(recallCopy("one")).toBeNull();
	});

	it("is dropped by a copy in another tab, which tells nothing of what it copied", async () => {
		const other = new BroadcastChannel("neo-copied");
		const heard: unknown[] = [];
		other.onmessage = (event) => heard.push(event.data);
		rememberCopy("one", "1");
		other.postMessage(null);
		await vi.waitFor(() => expect(recallCopy("one")).toBeNull(), {
			timeout: 30_000,
		});

		document.body.dispatchEvent(new Event("copy", { bubbles: true }));
		await vi.waitFor(() => expect(heard).toEqual([null]), { timeout: 30_000 });
		other.close();
	});

	it("is dropped, here and in other tabs, when neod writes the clipboard itself", async () => {
		const other = new BroadcastChannel("neo-copied");
		const heard: unknown[] = [];
		other.onmessage = (event) => heard.push(event.data);
		vi.stubGlobal("navigator", {
			...navigator,
			clipboard: { writeText: vi.fn(async () => {}) },
		});
		for (const copy of [copyText, copyFromTerminal]) {
			rememberCopy("one", "1");
			await copy("something else");
			expect(recallCopy("one")).toBeNull();
		}
		await vi.waitFor(() => expect(heard).toEqual([null, null]), {
			timeout: 30_000,
		});
		other.close();
		vi.unstubAllGlobals();
	});

	it("is dropped when the session ends", () => {
		const client = new QueryClient();
		const handle = persistQueries(client);
		client.setQueryData(meQueryKey, { csrfToken: "token-a" });
		rememberCopy("one", "1");
		client.setQueryData(meQueryKey, null);
		expect(recallCopy("one")).toBeNull();
		handle.stop();
	});
});
