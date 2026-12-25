import { mentionElement, NOTE_COPY, thingCardElement } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	buildCopy,
	type CopyNode,
	hasOwnPicture,
	needsOwnCopy,
	type PictureBytes,
} from "./copy-pictures";

const url = (n: number) => `/api/notes/files/${String(n).padStart(12, "0")}`;
const img = (n: number, more: object = {}) => ({
	type: "img",
	url: url(n),
	children: [{ text: "" }],
	...more,
});
const p = (text: string, more: object = {}) => ({
	type: "p",
	children: [{ text }],
	...more,
});
const bytes = (size = 3, name?: string): PictureBytes => ({
	src: "data:image/png;base64,AAAA",
	bytes: size,
	name,
});
const parse = (html: string) =>
	new DOMParser().parseFromString(html, "text/html");

describe("hasOwnPicture", () => {
	it("only for pictures the page shows, at any depth", () => {
		expect(hasOwnPicture([p("a")])).toBe(false);
		expect(
			hasOwnPicture([
				{
					type: "img",
					url: "https://example.com/x.png",
					children: [{ text: "" }],
				},
			]),
		).toBe(false);
		expect(hasOwnPicture([{ type: "column_group", children: [img(1)] }])).toBe(
			true,
		);
	});
});

describe("buildCopy", () => {
	it("text with two pictures: data pictures that name their line, one line per picture", () => {
		const made = buildCopy(
			[
				p("Before"),
				img(1, { name: "boat.jpg" }),
				p("Between"),
				img(2, { caption: [{ text: "The [big]\nharbour" }] }),
				p("After"),
			],
			"ENC",
			() => bytes(),
		);
		expect(made.text).toBe(
			"Before\n[Image: boat.jpg]\nBetween\n[Image: The (big) harbour]\nAfter",
		);
		const doc = parse(made.html);
		const images = [...doc.querySelectorAll("img")];
		expect(images.map((i) => i.getAttribute("data-neo-image-line"))).toEqual([
			"1",
			"3",
		]);
		expect(images.map((i) => i.getAttribute("src"))).toEqual([
			"data:image/png;base64,AAAA",
			"data:image/png;base64,AAAA",
		]);
		expect(doc.querySelector("figcaption")?.textContent).toBe(
			"The [big]\nharbour",
		);
		expect(made.html).not.toContain("/api/notes/files/");
		// Slate's own fragment travels with it, so a paste into a note works as before.
		expect(
			doc
				.querySelector("[data-slate-fragment]")
				?.getAttribute("data-slate-fragment"),
		).toBe("ENC");
		expect(made.tooMany + made.notLoaded).toBe(0);
	});

	it("names a picture without caption or file name, and takes the name the server sent", () => {
		const made = buildCopy([img(1), img(2, { name: "" })], "E", (node) =>
			bytes(3, node.url === url(2) ? "sent.png" : undefined),
		);
		expect(made.text).toBe("[Image: picture]\n[Image: sent.png]");
	});

	it("keeps the formatting, and what a page holds is text, never markup", () => {
		const made = buildCopy(
			[
				{ type: "h2", children: [{ text: "Head" }] },
				{
					type: "p",
					children: [
						{ text: "bold", bold: true },
						{ text: " <img src=x onerror=alert(1)> " },
						{
							type: "a",
							url: "https://example.com/",
							children: [{ text: "link" }],
						},
						{
							type: "a",
							url: "javascript:alert(1)",
							children: [{ text: "bad" }],
						},
					],
				},
				p("one", { indent: 1, listStyleType: "disc" }),
				p("two", { indent: 2, listStyleType: "disc" }),
				p("done", { indent: 1, listStyleType: "todo", checked: true }),
				{
					type: "code_block",
					children: [
						{ type: "code_line", children: [{ text: "a = 1" }] },
						{ type: "code_line", children: [{ text: "b = 2" }] },
					],
				},
				{
					type: "table",
					children: [
						{
							type: "tr",
							children: [
								{ type: "td", children: [p("x")] },
								{ type: "td", children: [p("y")] },
							],
						},
					],
				},
				img(1),
			],
			"E",
			() => bytes(),
		);
		const doc = parse(made.html);
		expect(doc.querySelector("h2")?.textContent).toBe("Head");
		expect(doc.querySelector("strong")?.textContent).toBe("bold");
		expect(doc.querySelectorAll("img")).toHaveLength(1);
		expect(
			[...doc.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual(["https://example.com/"]);
		expect(doc.querySelectorAll("ul ul li")).toHaveLength(1);
		expect(doc.querySelector("pre")?.textContent).toBe("a = 1\nb = 2");
		expect(doc.querySelectorAll("td")).toHaveLength(2);
		expect(made.text).toBe(
			"Head\nbold <img src=x onerror=alert(1)> linkbad\none\ntwo\ndone\na = 1\nb = 2\nx\ty\n[Image: picture]",
		);
		expect(doc.querySelector("img")?.getAttribute("data-neo-image-line")).toBe(
			"8",
		);
	});

	it("counts lines through a soft break and a table with a picture", () => {
		const made = buildCopy(
			[
				p("a\nb"),
				{
					type: "table",
					children: [
						{
							type: "tr",
							children: [
								{ type: "td", children: [p("x")] },
								{ type: "td", children: [img(1)] },
							],
						},
					],
				},
			],
			"E",
			() => bytes(),
		);
		expect(made.text.split("\n")).toEqual(["a", "b", "x", "[Image: picture]"]);
		expect(
			parse(made.html)
				.querySelector("img")
				?.getAttribute("data-neo-image-line"),
		).toBe("3");
	});

	const item = (text: string) => p(text, { indent: 1, listStyleType: "disc" });
	const between: [string, object][] = [
		["a picture", img(1)],
		["a line", { type: "hr", children: [{ text: "" }] }],
		["a file", { type: "file", name: "a.pdf", children: [{ text: "" }] }],
		[
			"another site's picture",
			{
				type: "img",
				url: "https://example.com/x.png",
				children: [{ text: "" }],
			},
		],
		[
			"an embed",
			{
				type: "media_embed",
				url: "https://example.com/v",
				children: [{ text: "" }],
			},
		],
		[
			"code",
			{
				type: "code_block",
				children: [{ type: "code_line", children: [{ text: "x" }] }],
			},
		],
		[
			"a table",
			{
				type: "table",
				children: [
					{ type: "tr", children: [{ type: "td", children: [p("x")] }] },
				],
			},
		],
	];
	const made = (nodes: object[]) =>
		parse(
			buildCopy([img(9), ...nodes] as never, "E", () => bytes()).html,
		).querySelector("[data-slate-fragment]") as Element;
	const tags = (root: Element) =>
		[...root.children].slice(1).map((child) => child.tagName);

	it.each(between)(
		"keeps %s between two list items in its place",
		(_, node) => {
			const found = tags(made([item("a"), node, item("b")]));
			expect(found).toHaveLength(3);
			expect([found[0], found[2]]).toEqual(["UL", "UL"]);
			expect(found[1]).not.toBe("UL");
		},
	);

	it.each(between.filter(([name]) => name !== "a table"))(
		"keeps %s that is itself a list item inside the list",
		(_, node) => {
			const root = made([
				item("a"),
				{ ...node, indent: 1, listStyleType: "disc" },
				item("b"),
			]);
			expect(tags(root)).toEqual(["UL"]);
			const items = root.querySelectorAll(":scope > ul > li");
			expect(items).toHaveLength(3);
			expect(items[1]?.textContent === "a").toBe(false);
		},
	);

	it("leaves out what is over 10 pictures or 20 MB, keeping its line", () => {
		const eleven = Array.from({ length: 11 }, (_, i) => img(i));
		const many = buildCopy(eleven, "E", () => bytes());
		expect(parse(many.html).querySelectorAll("img")).toHaveLength(
			NOTE_COPY.MAX_IMAGES,
		);
		expect(many.text.split("\n")).toHaveLength(11);
		expect(many.tooMany).toBe(1);

		const big = buildCopy([img(1), img(2), img(3)], "E", (node) =>
			bytes(node.url === url(2) ? NOTE_COPY.MAX_BYTES : 10),
		);
		expect(parse(big.html).querySelectorAll("img")).toHaveLength(2);
		expect(big.tooMany).toBe(1);
		expect(big.text.split("\n")).toHaveLength(3);
	});

	it("a picture whose bytes were not kept does not fit, and counts as too many", () => {
		const made = buildCopy([img(1), img(2)], "E", (node) =>
			node.url === url(1) ? { bytes: 5 } : bytes(),
		);
		expect(parse(made.html).querySelectorAll("img")).toHaveLength(1);
		expect(made.tooMany).toBe(1);
	});

	it("a picture that is not loaded is left out and counted", () => {
		const made = buildCopy([p("a"), img(1)], "E", () => null);
		expect(parse(made.html).querySelector("img")).toBeNull();
		expect(made.notLoaded).toBe(1);
		expect(made.text).toBe("a\n[Image: picture]");
	});
});

describe("drawn things, copied to other programs", () => {
	const t = (text: string) => ({ text });
	const fragment = [
		{ type: "callout", variant: "warning", children: [t("hot pot")] },
		{
			type: "p",
			children: [
				t("days "),
				{ type: "inline_equation", children: [t("a<b")] },
				t(" left"),
			],
		},
		{ type: "equation", children: [t("x^2")] },
		{
			type: "tabs",
			children: [
				{
					type: "tab",
					children: [
						{ type: "tab_title", children: [t("build-vm")] },
						p("updates"),
					],
				},
			],
		},
	];

	it("is asked for when there is a formula or tabs, not for text alone", () => {
		expect(needsOwnCopy([p("a")])).toBe(false);
		for (const node of fragment.slice(1))
			expect(needsOwnCopy([node])).toBe(true);
	});

	it("gives the source of a formula and every tab with its name, as text and HTML", () => {
		const made = buildCopy(fragment, "ENC", () => null);
		expect(made.text).toBe(
			"Warning\nhot pot\ndays $a<b$ left\n$$x^2$$\nbuild-vm\nupdates",
		);
		const doc = parse(made.html);
		expect([...doc.querySelectorAll("code")].map((c) => c.textContent)).toEqual(
			["$a<b$", "$$x^2$$"],
		);
		expect(doc.querySelector("b")?.textContent).toBe("Warning");
		expect(
			[...doc.querySelectorAll("strong")].map((s) => s.textContent),
		).toEqual(["build-vm"]);
		// text as text, never as markup
		expect(made.html).toContain("a&lt;b");
	});
});

it("copies a mention as its name in its line, and a card as the name of its thing", () => {
	const nodes = [
		{
			type: "p",
			children: [
				{ text: "see " },
				mentionElement("machine", "m-1-secret", "build-vm"),
				{ text: " now" },
			],
		},
		thingCardElement("backup", "item-secret", "Photos nightly"),
		{
			type: "p",
			children: [
				{ text: "" },
				mentionElement("page", "abcdefghijkl", "<i>x</i>"),
				{ text: "" },
			],
		},
	] as CopyNode[];
	expect(needsOwnCopy(nodes)).toBe(true);
	const { html, text } = buildCopy(nodes, "x", () => null);
	expect(text).toBe("see build-vm now\nPhotos nightly\n<i>x</i>");
	expect(html).toContain("<p>see build-vm now</p>");
	expect(html).toContain("&lt;i&gt;x&lt;/i&gt;");
	expect(html.replace(/ data-slate-fragment="[^"]*"/, "")).not.toContain(
		"secret",
	);
});

describe("colours and alignment in another program", () => {
	const styled = [
		{
			type: "p",
			align: "center",
			textBg: "yellow",
			children: [
				{ text: "plain " },
				{ text: "red", textColor: "red", textBg: "gray" },
				{ text: " bad", textColor: "url(x)" },
			],
		},
	];

	it("are copied as fixed values, the text as it is", () => {
		expect(needsOwnCopy(styled)).toBe(true);
		const { html, text } = buildCopy(styled, "x", () => null);
		expect(text).toBe("plain red bad");
		const made = new DOMParser().parseFromString(html, "text/html");
		const line = made.querySelector("p") as HTMLElement;
		expect(line.style.textAlign).toBe("center");
		expect(line.style.backgroundColor).not.toBe("");
		const spans = [...made.querySelectorAll("span")];
		expect(spans.map((s) => s.textContent)).toEqual(["red"]);
		expect((spans[0] as HTMLElement).style.color).toBe("rgb(179, 32, 42)");
		expect(html).not.toContain("url(");
	});

	it("leave a plain line to the browser", () => {
		expect(
			needsOwnCopy([{ type: "p", align: "left", children: [{ text: "a" }] }]),
		).toBe(false);
	});
});
