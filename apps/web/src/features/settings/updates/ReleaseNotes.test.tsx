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

	it("drops a tag up to the first close, and leaves text after a tag that never closes", () => {
		expect(stripHtml("a<b <i>c</i>d")).toBe("acd");
		expect(stripHtml("a <b and more")).toBe("a <b and more");
	});

	it("matches the element names in any case and a closing tag with spaces", () => {
		expect(stripHtml("a<SCRIPT type=x>1</ScRiPt  >b<Style>2</STYLE\n>c")).toBe(
			"abc",
		);
	});

	it("drops each element up to its own closing tag", () => {
		expect(stripHtml("a<script>1</script>b<script>2</script>c")).toBe("abc");
		expect(stripHtml("a<script>1</style>b</script>c")).toBe("ac");
		expect(stripHtml("a<script>1</style>b")).toBe("a");
		expect(stripHtml("a<script>1</scripts>b</script>c")).toBe("ac");
	});

	it("does not take a longer tag name for a script or style element", () => {
		expect(stripHtml("a<scripty>b</scripty>c")).toBe("abc");
		expect(stripHtml("a<styles>b</styles>c")).toBe("abc");
	});

	it("leaves an opening tag that never ends", () => {
		expect(stripHtml("a<script x")).toBe("a<script x");
		expect(stripHtml("a<script x<script y")).toBe("a<script x<script y");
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

describe("parseInline on unclosed marks", () => {
	it("keeps an unclosed link, bold or code as plain text", () => {
		expect(parseInline("a [b](c and **d and `e")).toEqual([
			{ kind: "text", text: "a [b](c and **d and `e" },
		]);
		expect(parseInline("![x]( ")).toEqual([{ kind: "text", text: "![x]( " }]);
	});

	it("reads the address up to the first space and drops a title", () => {
		expect(parseInline('[a](  https://example.com/x "title")')).toEqual([
			{ kind: "text", text: "a " },
			{ kind: "url", text: "(https://example.com/x)" },
		]);
		expect(parseInline("[a]()")).toEqual([{ kind: "text", text: "a " }]);
	});

	it("does not take an empty bold or code mark", () => {
		expect(parseInline("**** ``")).toEqual([{ kind: "text", text: "**** ``" }]);
	});
});

describe("hostile notes", () => {
	// The notes may be 16 KiB (NEO_RELEASE.NOTES_MAX_BYTES). The old link pattern took minutes on these lines. The bound is generous
	// (the linear scan takes a few milliseconds) so a loaded machine does not make this flaky.
	const BOUND_MS = 200;
	const KIB16 = 16 * 1024;
	const hostile: Record<string, string> = {
		"unclosed link starts": "[a](".repeat(4000),
		"unclosed link starts with an address": "[a](x".repeat(3200),
		"one start and a long address": `[a](${"x".repeat(KIB16)}`,
		"brackets without a close": "[".repeat(KIB16),
		"closed labels without an address": "[a]".repeat(5000),
		"image starts": "![a](".repeat(3200),
		"bold starts": "**a".repeat(5000),
		"code starts": "`a".repeat(8000),
		"tag starts": "<a".repeat(8000),
		"closing tag starts": "</a ".repeat(4000),
		"angle brackets": "<".repeat(KIB16),
		"spaces before text": `${" ".repeat(KIB16 - 1)}x`,
		"heading marks and spaces": `#${" ".repeat(KIB16 - 1)}`,
		"script starts": "<script>".repeat(2000),
		"script starts without an end": "<script ".repeat(2000),
		"closing tag starts after a script": `<script>${"</script ".repeat(2000)}`,
		"closing tags of the other element": `<script>${"</style>".repeat(2300)}`,
		"many closed elements": "<style></style>".repeat(1000),
		"comment starts": "<!--".repeat(4000),
	};

	for (const [name, text] of Object.entries(hostile)) {
		it(`parses ${name} within the time bound`, () => {
			const start = performance.now();
			parseNotes(text);
			expect(performance.now() - start).toBeLessThan(BOUND_MS);
		});
	}

	it("renders a 16 KiB note of unclosed links within the time bound", () => {
		const start = performance.now();
		render(<ReleaseNotes notes={"[a](".repeat(4000)} />);
		// The first render of a page in jsdom is slow by itself; the old pattern took minutes here.
		expect(performance.now() - start).toBeLessThan(2000);
		expect(screen.getByRole("region", { name: "Release notes" })).toBeTruthy();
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
			screen.getByRole("region", { name: "Release notes" }).textContent,
		).toContain("(javascript:alert(1))");
	});

	it("renders nothing for empty notes", () => {
		const { container } = render(<ReleaseNotes notes={" \n "} />);
		expect(container.textContent).toBe("");
	});
});
