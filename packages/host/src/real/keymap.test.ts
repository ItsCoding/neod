import { describe, expect, test } from "vitest";
import { KEYSYM, keyToKeysyms, textToStrokes } from "./keymap.js";

const ascii = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) =>
	String.fromCharCode(0x20 + i),
);

describe("textToStrokes", () => {
	test.each(["en-us", "en-gb", "de"] as const)(
		"every printable ASCII character has strokes on %s",
		(keymap) => {
			for (const char of ascii) {
				const strokes = textToStrokes(char, keymap);
				expect(strokes.length, JSON.stringify(char)).toBeGreaterThanOrEqual(1);
				// A dead key (de: ^ and `) is followed by a space; nothing else is more than one press.
				if (keymap === "de" && (char === "^" || char === "`")) {
					expect(strokes).toHaveLength(2);
					expect(strokes[1]).toEqual({ keysym: KEYSYM.space });
				} else expect(strokes).toHaveLength(1);
				// The keysym of ASCII is its code point.
				expect(strokes[0]?.keysym).toBe(char.charCodeAt(0));
			}
		},
	);

	test("en-us: shift for capitals and the shifted punctuation, none for the rest", () => {
		expect(textToStrokes("aA1!@", "en-us")).toEqual([
			{ keysym: 0x61 },
			{ keysym: 0x41, shift: true },
			{ keysym: 0x31 },
			{ keysym: 0x21, shift: true },
			{ keysym: 0x40, shift: true },
		]);
		for (const plain of "`-=[]\\;',./ 0123456789")
			expect(textToStrokes(plain, "en-us")[0]?.shift, plain).toBeUndefined();
		for (const shifted of '~!@#$%^&*()_+{}|:"<>?')
			expect(textToStrokes(shifted, "en-us")[0]?.shift, shifted).toBe(true);
	});

	test("de: @ and the euro sign are AltGr, the brackets and the backslash too", () => {
		expect(textToStrokes("@", "de")).toEqual([{ keysym: 0x40, altgr: true }]);
		expect(textToStrokes("€", "de")).toEqual([{ keysym: 0x20ac, altgr: true }]);
		for (const char of "[]{}\\~|")
			expect(textToStrokes(char, "de")[0]?.altgr, char).toBe(true);
	});

	test("de: the German punctuation needs shift where the layout says so", () => {
		for (const char of "!\"$%&/()=?*'_:;>")
			expect(textToStrokes(char, "de")[0]?.shift, char).toBe(true);
		for (const char of "#+,-.< ")
			expect(textToStrokes(char, "de")[0]?.shift, char).toBeUndefined();
	});

	test("de: umlauts, sharp s, section and degree signs", () => {
		expect(textToStrokes("äöüß", "de")).toEqual([
			{ keysym: 0xe4 },
			{ keysym: 0xf6 },
			{ keysym: 0xfc },
			{ keysym: 0xdf },
		]);
		expect(textToStrokes("ÄÖÜ§°", "de")).toEqual([
			{ keysym: 0xc4, shift: true },
			{ keysym: 0xd6, shift: true },
			{ keysym: 0xdc, shift: true },
			{ keysym: 0xa7, shift: true },
			{ keysym: 0xb0, shift: true },
		]);
	});

	test("de: a dead key is followed by a space so the character shows", () => {
		expect(textToStrokes("^", "de")).toEqual([
			{ keysym: 0x5e },
			{ keysym: KEYSYM.space },
		]);
		expect(textToStrokes("´", "de")).toEqual([
			{ keysym: 0xb4 },
			{ keysym: KEYSYM.space },
		]);
	});

	test("en-gb: the pound sign is shift, the euro sign AltGr", () => {
		expect(textToStrokes("£€", "en-gb")).toEqual([
			{ keysym: 0xa3, shift: true },
			{ keysym: 0x20ac, altgr: true },
		]);
	});

	test("newline and tab are Return and Tab, a CRLF pair is one Return", () => {
		expect(
			textToStrokes("a\nb\tc\r\nd\re", "en-us").map((s) => s.keysym),
		).toEqual([
			0x61,
			KEYSYM.Return,
			0x62,
			KEYSYM.Tab,
			0x63,
			KEYSYM.Return,
			0x64,
			KEYSYM.Return,
			0x65,
		]);
	});

	test.each([
		["en-us", "€"],
		["en-us", "ä"],
		["de", "é"],
		["de", "😀"],
		["en-us", "\u0007"],
	] as const)(
		"%s cannot type %j: INVALID naming the character",
		(keymap, char) => {
			expect(() => textToStrokes(`ab${char}`, keymap)).toThrowError(
				expect.objectContaining({
					code: "INVALID",
					message: expect.stringContaining(`"${char}"`),
				}),
			);
		},
	);

	test.each(["de-ch", "fr", "es", "it"] as const)(
		"the %s keymap is refused by name",
		(keymap) => {
			expect(() => textToStrokes("a", keymap)).toThrowError(
				expect.objectContaining({
					code: "INVALID",
					message: expect.stringContaining(keymap),
				}),
			);
		},
	);
});

describe("keyToKeysyms", () => {
	test("named keys", () => {
		expect(keyToKeysyms("Return", "de")).toEqual([KEYSYM.Return]);
		expect(keyToKeysyms("enter", "de")).toEqual([KEYSYM.Return]);
		expect(keyToKeysyms("Escape", "de")).toEqual([KEYSYM.Escape]);
		expect(keyToKeysyms("Page_Down", "de")).toEqual([KEYSYM.Page_Down]);
		expect(keyToKeysyms("BackSpace", "de")).toEqual([KEYSYM.BackSpace]);
		expect(keyToKeysyms("F1", "de")).toEqual([0xffbe]);
		expect(keyToKeysyms("f12", "de")).toEqual([0xffc9]);
		expect(keyToKeysyms("space", "de")).toEqual([0x20]);
	});

	test("combinations list the modifiers first, in order", () => {
		expect(keyToKeysyms("ctrl+alt+Delete", "de")).toEqual([
			KEYSYM.Control_L,
			KEYSYM.Alt_L,
			KEYSYM.Delete,
		]);
		expect(keyToKeysyms("ctrl+shift+t", "en-us")).toEqual([
			KEYSYM.Control_L,
			KEYSYM.Shift_L,
			0x74,
		]);
		expect(keyToKeysyms("super", "de")).toEqual([KEYSYM.Super_L]);
		expect(keyToKeysyms("alt+Tab", "de")).toEqual([KEYSYM.Alt_L, KEYSYM.Tab]);
	});

	test("a character that needs a modifier on the layout brings it along", () => {
		expect(keyToKeysyms("@", "de")).toEqual([KEYSYM.AltGr, 0x40]);
		expect(keyToKeysyms("A", "en-us")).toEqual([KEYSYM.Shift_L, 0x41]);
		expect(keyToKeysyms("shift+A", "en-us")).toEqual([KEYSYM.Shift_L, 0x41]);
	});

	test("plus as a key", () => {
		expect(keyToKeysyms("+", "en-us")).toEqual([KEYSYM.Shift_L, 0x2b]);
		expect(keyToKeysyms("ctrl++", "de")).toEqual([KEYSYM.Control_L, 0x2b]);
	});

	test.each(["", "ctrl+", "Hyper", "foo+a", "ctrl+Enterx"])(
		"%j is INVALID",
		(text) => {
			expect(() => keyToKeysyms(text, "de")).toThrowError(
				expect.objectContaining({ code: "INVALID" }),
			);
		},
	);
});

describe("a keymap neod does not recognise (null)", () => {
	test("typed text is refused with a reason the owner can read", () => {
		expect(() => textToStrokes("abc", null)).toThrowError(
			expect.objectContaining({
				code: "INVALID",
				message: expect.stringMatching(/keymap.*Hardware/s),
			}),
		);
	});

	test("a single character as a key is refused, named keys and modifiers stay", () => {
		expect(() => keyToKeysyms("a", null)).toThrowError(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(keyToKeysyms("Return", null)).toEqual([KEYSYM.Return]);
		expect(keyToKeysyms("ctrl+alt+Delete", null)).toEqual([
			KEYSYM.Control_L,
			KEYSYM.Alt_L,
			KEYSYM.Delete,
		]);
		expect(keyToKeysyms("F5", null)).toEqual([0xffbd + 5]);
	});
});
