import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { forgetCopy, recallCopy, rememberCopy } from "./copied-pictures";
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
