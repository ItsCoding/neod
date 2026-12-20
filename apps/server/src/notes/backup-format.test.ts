import { describe, expect, test } from "vitest";
import {
	attachmentIdsOf,
	BACKUP_FORMAT,
	BACKUP_VERSION,
	type BackupInput,
	checkContent,
	checkReadable,
	MAX_BACKUP_BYTES,
	parseBackup,
	serializeBackup,
} from "./backup-format.js";

const input = (content: unknown[], over: Partial<BackupInput> = {}) =>
	({
		id: "abcdefghij12",
		title: "Page",
		parentId: null,
		ancestors: [],
		tags: [],
		createdAt: 1,
		updatedAt: 2,
		trashedAt: null,
		content,
		files: [],
		...over,
	}) satisfies BackupInput;

const roundTrip = (content: unknown[]) => {
	const parsed = parseBackup(serializeBackup(input(content)));
	if (!parsed.ok) throw new Error(parsed.reason);
	return parsed.file.content;
};

// One node of every kind the editor can produce (apps/web/src/features/notes/editor/plugins.ts) with the attributes the
// plugins put on them, plus the marks and block styles that are easiest to lose in a conversion.
const text = (t: string, marks: Record<string, unknown> = {}) => ({
	text: t,
	...marks,
});
const EVERY_NODE: Record<string, unknown> = {
	paragraph: { type: "p", children: [text("plain")] },
	"heading 1-6": [1, 2, 3, 4, 5, 6].map((n) => ({
		type: `h${n}`,
		children: [text(`h${n}`)],
	})),
	blockquote: { type: "blockquote", children: [text("quote")] },
	hr: { type: "hr", children: [text("")] },
	"marks (bold, italic, underline, strike, code, sub, sup, kbd, highlight)": {
		type: "p",
		children: [
			text("b", { bold: true }),
			text("i", { italic: true }),
			text("u", { underline: true }),
			text("s", { strikethrough: true }),
			text("c", { code: true }),
			text("sub", { subscript: true }),
			text("sup", { superscript: true }),
			text("k", { kbd: true }),
			text("h", { highlight: true }),
		],
	},
	"colour, background, size, family": {
		type: "p",
		children: [
			text("red", { color: "#ff0000" }),
			text("bg", { backgroundColor: "rgb(0, 255, 0)" }),
			text("big", { fontSize: "32px" }),
			text("mono", { fontFamily: "ui-monospace, monospace" }),
		],
	},
	"alignment, indent, line height": {
		type: "p",
		align: "justify",
		indent: 2,
		lineHeight: 1.5,
		children: [text("a")],
	},
	link: {
		type: "p",
		children: [
			text(""),
			{
				type: "a",
				url: "https://example.com/?q=1&r=2",
				target: "_blank",
				children: [text("link")],
			},
			text(""),
		],
	},
	"lists (bulleted, numbered, todo, nested)": [
		{
			type: "p",
			indent: 1,
			listStyleType: "disc",
			children: [text("item")],
		},
		{
			type: "p",
			indent: 2,
			listStyleType: "decimal",
			listStart: 3,
			children: [text("nested")],
		},
		{
			type: "p",
			indent: 1,
			listStyleType: "todo",
			checked: true,
			children: [text("done")],
		},
	],
	"code block": {
		type: "code_block",
		lang: "ts",
		children: [
			{ type: "code_line", children: [text("const a = 1;")] },
			{ type: "code_line", children: [text("  return `x`;")] },
		],
	},
	table: {
		type: "table",
		colSizes: [120, 200],
		children: [
			{
				type: "tr",
				children: [
					{
						type: "th",
						attributes: { colspan: "2" },
						background: "#eee",
						children: [{ type: "p", children: [text("head")] }],
					},
				],
			},
			{
				type: "tr",
				children: [
					{
						type: "td",
						children: [{ type: "p", children: [text("cell")] }],
					},
					{
						type: "td",
						children: [{ type: "p", children: [text("cell 2")] }],
					},
				],
			},
		],
	},
	toggle: [
		{ type: "toggle", children: [text("summary")] },
		{ type: "p", indent: 1, children: [text("inside")] },
	],
	callout: {
		type: "callout",
		variant: "warning",
		icon: "x",
		children: [text("note")],
	},
	columns: {
		type: "column_group",
		children: [
			{
				type: "column",
				width: "50%",
				children: [{ type: "p", children: [text("left")] }],
			},
			{
				type: "column",
				width: "50%",
				children: [{ type: "p", children: [text("right")] }],
			},
		],
	},
	"image / video / audio / file": [
		{
			type: "img",
			url: "/api/notes/files/abcdefghij12",
			name: "a.png",
			width: 300,
			align: "center",
			caption: [text("cap")],
			children: [text("")],
		},
		{
			type: "video",
			url: "/api/notes/files/bcdefghijk12",
			children: [text("")],
		},
		{
			type: "audio",
			url: "/api/notes/files/cdefghijkl12",
			children: [text("")],
		},
		{
			type: "file",
			url: "/api/notes/files/defghijklm12",
			name: "a.pdf",
			children: [text("")],
		},
	],
	"elements and marks the editor does not have yet (equation, mention, date, comment, suggestion)":
		[
			{ type: "equation", texExpression: "\\frac{a}{b}", children: [text("")] },
			{
				type: "p",
				children: [
					text(""),
					{ type: "mention", value: "Alice", children: [text("")] },
					{ type: "date", date: "2026-11-07", children: [text("")] },
					text("c", { comment: true, comment_1: true }),
					text("s", { suggestion: true, suggestion_2: { type: "insert" } }),
					text(""),
				],
			},
		],
	"text that JSON must escape": {
		type: "p",
		children: [
			text('quote " backslash \\ newline \n tab \t nul \u0000   😀 </script>'),
		],
	},
};

describe("round trip", () => {
	for (const [name, nodes] of Object.entries(EVERY_NODE)) {
		test(`${name} comes back exactly`, () => {
			const content = Array.isArray(nodes) ? nodes : [nodes];
			expect(roundTrip(content)).toEqual(content);
		});
	}

	test("the whole document at once, and the same bytes every time (sorted keys)", () => {
		const content = Object.values(EVERY_NODE).flat();
		expect(roundTrip(content)).toEqual(content);
		const shuffled = content.map((n) =>
			Object.fromEntries(Object.entries(n as object).reverse()),
		);
		expect(serializeBackup(input(shuffled))).toBe(
			serializeBackup(input(content)),
		);
	});

	test("metadata survives", () => {
		const files = [
			{
				id: "abcdefghij12",
				name: "a.png",
				storedName: "x.png",
				mime: "image/png",
			},
		];
		const parsed = parseBackup(
			serializeBackup(
				input([], {
					title: "Mein Plan äöü",
					parentId: "fold00000001",
					ancestors: [{ id: "fold00000001", title: "F" }],
					tags: ["a", "b"],
					trashedAt: 99,
					files,
				}),
			),
		);
		expect(parsed).toMatchObject({
			ok: true,
			file: {
				format: BACKUP_FORMAT,
				version: BACKUP_VERSION,
				title: "Mein Plan äöü",
				parentId: "fold00000001",
				ancestors: [{ id: "fold00000001", title: "F" }],
				tags: ["a", "b"],
				createdAt: 1,
				updatedAt: 2,
				trashedAt: 99,
				files,
			},
		});
	});
});

describe("hostile files", () => {
	const good = () =>
		JSON.parse(serializeBackup(input([]))) as Record<string, unknown>;
	const reasonOf = (value: unknown) => {
		const r = parseBackup(
			typeof value === "string" ? value : JSON.stringify(value),
		);
		return r.ok ? "ok" : r.reason;
	};

	test("not JSON, not an object, other formats and versions are refused", () => {
		expect(reasonOf("{nope")).toMatch(/not JSON/);
		expect(reasonOf("")).toMatch(/not JSON/);
		expect(reasonOf("null")).toMatch(/not a Notes backup/);
		expect(reasonOf("[]")).toMatch(/not a Notes backup/);
		expect(reasonOf({ ...good(), format: "other" })).toMatch(
			/not a Notes backup/,
		);
		expect(reasonOf({ ...good(), version: 2 })).toMatch(/newer format/);
		expect(reasonOf({ ...good(), version: 0 })).toMatch(/not a Notes backup/);
	});

	test("wrong types and out-of-range fields are refused", () => {
		for (const bad of [
			{ id: "../../etc" },
			{ id: "ABCDEFGHIJ12" },
			{ title: 5 },
			{ title: "x".repeat(1001) },
			{ parentId: 5 },
			{ tags: "a" },
			{ tags: Array.from({ length: 101 }, () => "t") },
			{ createdAt: -1 },
			{ updatedAt: 1.5 },
			{ trashedAt: "yesterday" },
			{ content: {} },
			{ content: "text" },
			{ files: [{ id: "x", name: "a", storedName: "b" }] },
			{
				ancestors: Array.from({ length: 65 }, () => ({
					id: "abcdefghij12",
					title: "t",
				})),
			},
		])
			expect(
				reasonOf({ ...good(), ...bad }),
				JSON.stringify(bad).slice(0, 40),
			).not.toBe("ok");
	});

	test("content: top-level non-objects, too deep and too many nodes are refused", () => {
		expect(reasonOf({ ...good(), content: [1] })).toMatch(/not an object/);
		expect(reasonOf({ ...good(), content: [null] })).toMatch(/not an object/);
		expect(reasonOf({ ...good(), content: [[]] })).toMatch(/not an object/);
		let deep: unknown = { text: "x" };
		for (let i = 0; i < 200; i++) deep = { children: [deep] };
		expect(reasonOf({ ...good(), content: [deep] })).toMatch(
			/nested too deeply/,
		);
		const many = Array.from({ length: 2_000_001 }, () => ({}));
		expect(() => checkContent(many)).toThrow(/too many nodes/);
	});

	test("a file over the size cap is not even parsed", () => {
		const tooLarge = { ok: false, reason: "The file is too large" };
		expect(parseBackup("x".repeat(MAX_BACKUP_BYTES + 1))).toEqual(tooLarge);
		// valid-looking bytes, so only the cap can be what refuses them
		const bytes = new Uint8Array(MAX_BACKUP_BYTES + 1).fill(32);
		expect(parseBackup(bytes)).toEqual(tooLarge);
		// the string cap counts bytes: this has fewer characters than the cap and more bytes
		expect(parseBackup("\u00e9".repeat(MAX_BACKUP_BYTES / 2 + 1))).toEqual(
			tooLarge,
		);
	});

	test("a file made of millions of empty objects or of deep nesting is refused before it is parsed", () => {
		const many = `[${"{},".repeat(4_100_000)}{}]`;
		expect(many.length).toBeLessThan(MAX_BACKUP_BYTES);
		expect(parseBackup(many)).toEqual({
			ok: false,
			reason: "The note has too many nodes",
		});
		expect(parseBackup("[".repeat(500))).toEqual({
			ok: false,
			reason: "The note is nested too deeply",
		});
		// an escaped quote does not end the string: the brackets after it are still text
		expect(parseBackup(`{"title":"a\\"${"[[".repeat(500)}"}`)).toMatchObject({
			ok: false,
			reason: "The file is not a Notes backup",
		});
		// ...and a backslash before the closing quote (an escaped backslash) does end it
		expect(parseBackup(`{"title":"a\\\\"}${"[".repeat(500)}`)).toEqual({
			ok: false,
			reason: "The note is nested too deeply",
		});
		// brackets inside strings do not count
		expect(parseBackup(`{"title":"${"[{".repeat(500)}"}`)).toMatchObject({
			ok: false,
			reason: "The file is not a Notes backup",
		});
	});

	test("undefined values in the content are dropped, never refused", () => {
		const parsed = parseBackup(
			serializeBackup(
				input([
					{ type: "p", x: undefined, children: [{ text: "a", y: undefined }] },
				]),
			),
		);
		expect(parsed.ok && parsed.file.content).toEqual([
			{ type: "p", children: [{ text: "a" }] },
		]);
		expect(() => checkContent([{ f: () => 1 }])).toThrow(/JSON cannot carry/);
	});

	test("__proto__ and constructor keys are data, they change nothing", () => {
		const text = `{"format":"${BACKUP_FORMAT}","version":1,"id":"abcdefghij12","title":"t","parentId":null,"ancestors":[],"tags":[],"createdAt":null,"updatedAt":null,"trashedAt":null,"files":[],"content":[{"type":"p","__proto__":{"polluted":true},"constructor":{"x":1},"children":[{"text":"a"}]}]}`;
		const parsed = parseBackup(text);
		expect(parsed.ok).toBe(true);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	test("binary garbage and invalid UTF-8 do not throw", () => {
		expect(parseBackup(new Uint8Array([0xff, 0xfe, 0x00, 0x7b])).ok).toBe(
			false,
		);
		expect(parseBackup(new Uint8Array(0)).ok).toBe(false);
	});
});

describe("attachmentIdsOf", () => {
	test("finds ids in any string of the tree, sorted and without repeats, and ignores look-alikes", () => {
		const tree = [
			{
				type: "img",
				url: "/api/notes/files/bbbbbbbbbbbb",
				children: [{ text: "see /api/notes/files/aaaaaaaaaaaa here" }],
			},
			{
				type: "a",
				url: "https://x/api/notes/files/bbbbbbbbbbbb",
				children: [],
			},
			{ type: "p", children: [{ text: "/api/notes/files/short" }] },
			{ type: "p", children: [{ text: "/api/notes/files/ccccccccccccc" }] },
		];
		expect(attachmentIdsOf(tree)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
	});
});

describe("what the writer makes, the reader accepts", () => {
	test("checkReadable refuses what parseBackup would refuse", () => {
		expect(() => checkReadable("{}", 20_001)).toThrow(/too many attachments/);
		expect(() => checkReadable(`[${"[],".repeat(4_100_000)}[]]`, 0)).toThrow(
			/too many nodes/,
		);
		expect(() => checkReadable("[".repeat(200), 0)).toThrow(
			/nested too deeply/,
		);
		expect(() => checkReadable("{}", 20_000)).not.toThrow();
	});
});
