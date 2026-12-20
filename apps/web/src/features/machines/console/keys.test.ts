import { describe, expect, test } from "vitest";
import { functionKey, KEYSYM, textToKeys, textToKeysyms } from "./keys";

describe("textToKeysyms", () => {
	test("printable ASCII is its own keysym", () => {
		expect(textToKeysyms("aZ09 ~!@", "en-us")).toEqual(
			[..."aZ09 ~!@"].map((c) => c.charCodeAt(0)),
		);
	});

	test("de layout maps ä and @ keysyms", () => {
		expect(textToKeysyms("ä@", "de")).toEqual([0xe4, 0x40]);
		expect(textToKeysyms("ÄöüßÖÜ€", "de")).toEqual([
			0xc4, 0xf6, 0xfc, 0xdf, 0xd6, 0xdc, 0x20ac,
		]);
	});

	test("newline is Return, CRLF is one Return, tab is Tab", () => {
		expect(textToKeysyms("a\nb", "en-us")).toEqual([0x61, KEYSYM.Return, 0x62]);
		expect(textToKeysyms("a\r\nb\rc", "en-us")).toEqual([
			0x61,
			KEYSYM.Return,
			0x62,
			KEYSYM.Return,
			0x63,
		]);
		expect(textToKeysyms("\t", "en-us")).toEqual([KEYSYM.Tab]);
	});

	test("€ is reported unsupported for en-us, not dropped silently", () => {
		const r = textToKeys("5€ und ä", "en-us");
		expect(r.unsupported).toEqual(["€", "ä"]);
		expect(r.keysyms).toEqual([..."5 und "].map((c) => c.charCodeAt(0)));
	});

	test("an unsupported character is listed once, however often it appears", () => {
		expect(textToKeys("€€€", "en-us").unsupported).toEqual(["€"]);
	});

	test("characters no layout can type are unsupported everywhere", () => {
		for (const layout of ["en-us", "de", "fr"] as const) {
			const r = textToKeys("a\u0000b\u007fc日本😀", layout);
			expect(r.unsupported).toEqual(["\u0000", "\u007f", "日", "本", "😀"]);
			expect(r.keysyms).toEqual([0x61, 0x62, 0x63]);
		}
	});

	test("the other layouts add their own characters only", () => {
		expect(textToKeys("é", "fr").unsupported).toEqual([]);
		expect(textToKeys("é", "de").unsupported).toEqual(["é"]);
		expect(textToKeys("ñ", "es").unsupported).toEqual([]);
		expect(textToKeys("£", "en-gb").unsupported).toEqual([]);
		expect(textToKeys("£", "en-us").unsupported).toEqual(["£"]);
	});

	test("empty text gives nothing", () => {
		expect(textToKeys("", "de")).toEqual({ keysyms: [], unsupported: [] });
	});
});

describe("functionKey", () => {
	test("F1 and F12", () => {
		expect(functionKey(1)).toEqual({ keysym: 0xffbe, code: "F1" });
		expect(functionKey(12)).toEqual({ keysym: 0xffc9, code: "F12" });
	});
});
