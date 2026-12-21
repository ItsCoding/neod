import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockViewport } from "@/test/media";
import {
	parseInline,
	parseNotes,
	ReleaseNotes,
	stripHtml,
} from "./ReleaseNotes";

beforeEach(() => mockViewport(true));
afterEach(cleanup);

describe("stripHtml", () => {
	it("drops script and style elements with their content, comments and tags", () => {
		expect(
			stripHtml(
				"a<script>alert(1)</script>b<style>x{}</style>c<!-- hidden -->d<img src=x onerror=alert(1)>e<b>f</b>",
			),
		).toBe("abcdef");
	});

	it("drops an element that is never closed, to the end", () => {
		expect(stripHtml("ok<script>alert(1)")).toBe("ok");
	});

	it("keeps a plain comparison", () => {
		expect(stripHtml("1 < 2 and 3 > 2")).toBe("1 < 2 and 3 > 2");
	});
});

describe("parseInline", () => {
	it("turns a link into its text and the address as text", () => {
		expect(parseInline("see [the log](https://example.com/x) now")).toEqual([
			{ kind: "text", text: "see " },
			{ kind: "text", text: "the log " },
			{ kind: "url", text: "(https://example.com/x)" },
			{ kind: "text", text: " now" },
		]);
	});

	it("turns an image into its alt text and the address, never an image", () => {
		const parts = parseInline("![logo](https://example.com/a.png)");
		expect(parts.map((p) => p.kind)).toEqual(["text", "url"]);
	});

	it("reads bold and code", () => {
		expect(parseInline("**a** and `b`")).toEqual([
			{ kind: "bold", text: "a" },
			{ kind: "text", text: " and " },
			{ kind: "code", text: "b" },
		]);
	});
});

describe("parseNotes", () => {
	it("makes one block per non-empty line: headings, bullets, plain lines", () => {
		expect(
			parseNotes("# Title\n\n- one\n* two\nplain\n").map((b) => b.kind),
		).toEqual(["heading", "bullet", "bullet", "line"]);
	});
});

describe("ReleaseNotes", () => {
	it("renders no element from the notes but its own, and no link or image", () => {
		const { container } = render(
			<ReleaseNotes
				notes={
					"<a href='https://example.com'>x</a> [y](javascript:alert(1)) ![z](https://example.com/p.png)"
				}
			/>,
		);
		expect(container.querySelector("a")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("script")).toBeNull();
		expect(
			screen.getByRole("group", { name: "Release notes" }).textContent,
		).toContain("(javascript:alert(1))");
	});

	it("renders nothing for empty notes", () => {
		const { container } = render(<ReleaseNotes notes={" \n "} />);
		expect(container.textContent).toBe("");
	});
});
