import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { readme } from "./fixtures";
import { Gallery, ReadmeText } from "./Readme";
import { safeHref } from "./store-model";

const BASE = "https://github.com/o/r/blob/HEAD/";

describe("safeHref", () => {
	it("opens http(s) addresses, and relative paths against the repository's page", () => {
		expect(safeHref("https://example.org/a?b=1#c", BASE)).toBe(
			"https://example.org/a?b=1#c",
		);
		expect(safeHref("http://example.org", BASE)).toBe("http://example.org/");
		expect(safeHref("docs/guide.md", BASE)).toBe(
			"https://github.com/o/r/blob/HEAD/docs/guide.md",
		);
		expect(safeHref("../x", BASE)).toBe("https://github.com/o/r/blob/x");
	});

	it("opens nothing else", () => {
		for (const bad of [
			"javascript:alert(1)",
			"JaVaScRiPt:alert(1)",
			" javascript:alert(1)",
			"java\tscript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:x",
			"file:///etc/passwd",
			"mailto:me@example.org",
			"ftp://example.org/a",
			"blob:https://example.org/x",
			"#anchor",
			"",
			undefined,
			`https://example.org/${"a".repeat(2100)}`,
		])
			expect(safeHref(bad, BASE), String(bad)).toBeNull();
		// a relative path without a repository to lead to
		expect(safeHref("docs/guide.md", null)).toBeNull();
	});
});

describe("the README as the page draws it", () => {
	const hostile = [
		"# Title",
		"",
		"A [good link](https://example.org/a) and a [relative one](docs/guide.md).",
		"",
		"[bad](javascript:alert(1)) and [data](data:text/html;base64,PHNjcmlwdD4=) and [anchor](#top) and [mail](mailto:a@b.c).",
		"",
		"![tracker](https://tracker.example/pixel.png) ![local](docs/x.png)",
		"",
		"<script>window.pwned = 1</script>",
		'<img src="https://tracker.example/p.png" onerror="window.pwned = 2">',
		'<a href="javascript:window.pwned = 3" onclick="window.pwned = 4">raw html link</a>',
		'<iframe src="https://evil.example"></iframe>',
		"<style>body{display:none}</style>",
		"",
		"```html",
		'<img src="https://tracker.example/in-code.png">',
		"```",
	].join("\n");

	function draw() {
		return render(<ReadmeText markdown={hostile} base={BASE} />).container;
	}

	it("draws no image, script, frame or style from the text, and runs nothing", () => {
		const box = draw();
		expect(
			box.querySelectorAll(
				"img, script, iframe, style, object, embed, source, svg",
			),
		).toHaveLength(0);
		expect(box.querySelector("[onerror], [onclick], [onload]")).toBeNull();
		expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
	});

	it("draws a link only for an http(s) address, opened in a new tab without a referrer", () => {
		const box = draw();
		const links = [...box.querySelectorAll("a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"https://example.org/a",
			"https://github.com/o/r/blob/HEAD/docs/guide.md",
		]);
		for (const a of links) {
			expect(a.getAttribute("target")).toBe("_blank");
			expect(a.getAttribute("rel")).toBe("noopener noreferrer");
		}
		// the words of the links that are not allowed stay, as words
		expect(box.textContent).toContain("bad");
		expect(box.textContent).toContain("anchor");
		expect(
			box.querySelector(
				'a[href^="javascript"], a[href^="data"], a[href^="mailto"]',
			),
		).toBeNull();
	});

	it("shows the text and keeps code as code", () => {
		const box = draw();
		expect(within(box).getByRole("heading", { name: "Title" })).toBeTruthy();
		expect(box.textContent).toContain("in-code.png");
	});

	it("draws no link at all without a repository for the relative ones", () => {
		const { container } = render(
			<ReadmeText
				markdown="[a](docs/a.md) [b](https://example.org)"
				base={null}
			/>,
		);
		expect(
			[...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual(["https://example.org/"]);
	});
});

describe("the gallery", () => {
	const images = readme().images;

	it("shows the pictures from this server and nothing from elsewhere", () => {
		render(<Gallery images={images} />);
		const shown = screen.getAllByRole("img") as HTMLImageElement[];
		expect(shown).toHaveLength(2);
		for (const img of shown)
			expect(img.getAttribute("src")).toMatch(
				/^\/api\/catalog\/readme-image\//,
			);
	});

	it("draws nothing without pictures", () => {
		const { container } = render(<Gallery images={[]} />);
		expect(container.innerHTML).toBe("");
	});

	it("opens a picture larger on a click, steps through them and closes with Escape", async () => {
		const user = userEvent.setup();
		render(<Gallery images={images} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: /Open picture 1 of 2: The overview/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("1 of 2")).toBeTruthy();
		const big = within(dialog).getByRole("img") as HTMLImageElement;
		expect(big.getAttribute("src")).toBe(images[0]?.src);
		expect(big.className).toBe("sto-big");
		await user.click(within(dialog).getByRole("button", { name: "Next" }));
		expect(within(dialog).getByText("2 of 2")).toBeTruthy();
		expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
			images[1]?.src,
		);
		await user.click(within(dialog).getByRole("button", { name: "Next" }));
		expect(within(dialog).getByText("1 of 2")).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Previous" }));
		expect(within(dialog).getByText("2 of 2")).toBeTruthy();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("has no Next or Previous for a single picture", async () => {
		const user = userEvent.setup();
		render(<Gallery images={images.slice(0, 1)} />);
		await user.click(
			screen.getByRole("button", { name: /Open picture 1 of 1/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("button", { name: "Next" })).toBeNull();
	});
});
