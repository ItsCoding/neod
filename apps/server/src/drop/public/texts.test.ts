import { utcLongDay } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	DIRECT_TEXTS,
	formatSize,
	languageOf,
	PAGE_TEXTS,
	ROOM_TEXTS,
	UPLOAD_TEXTS,
} from "./texts.js";

describe("the language of a guest's page", () => {
	it.each([
		["de", "de"],
		["de-AT,de;q=0.9,en;q=0.8", "de"],
		["DE-ch", "de"],
		["en-GB,en;q=0.9,de;q=0.8", "en"],
		["fr-FR,fr;q=0.9,de;q=0.5,en;q=0.4", "de"],
		["en;q=0.3, de;q=0.7", "de"],
		["fr, it", "en"],
		["de;q=0, en", "en"],
		["", "en"],
		["*", "en"],
		[";;;,,q=", "en"],
	])("goes by what the browser asks for: %s", (header, lang) => {
		expect(languageOf(header)).toBe(lang);
	});

	it("is English when the browser says nothing", () => {
		expect(languageOf(undefined)).toBe("en");
		expect(languageOf(["de"])).toBe("en");
	});
});

describe("sizes and dates on a guest's page", () => {
	it("writes a size as the panel does, with a comma in German", () => {
		expect(formatSize(512, "en")).toBe("512 B");
		expect(formatSize(310_000, "en")).toBe("310 kB");
		expect(formatSize(4_100_000, "en")).toBe("4.1 MB");
		expect(formatSize(4_100_000, "de")).toBe("4,1 MB");
		expect(formatSize(184_000_000, "de")).toBe("184 MB");
	});

	it("names the last day with its weekday", () => {
		const at = Date.UTC(2027, 0, 2, 12);
		expect(utcLongDay(at, "en")).toBe("Saturday, 2 January");
		expect(utcLongDay(at, "de")).toBe("Samstag, 2. Januar");
		expect(utcLongDay(Date.UTC(2027, 2, 31, 23, 59), "de")).toBe(
			"Mittwoch, 31. März",
		);
	});
});

describe("the two languages", () => {
	it.each([
		["pages", PAGE_TEXTS],
		["the upload script", UPLOAD_TEXTS],
		["the room script", ROOM_TEXTS],
		["the direct script", DIRECT_TEXTS],
	])("have the same texts, with the same blanks to fill (%s)", (_, texts) => {
		const blanks = (text: string) => (text.match(/[{][a-z]+[}]/g) ?? []).sort();
		expect(Object.keys(texts.de).sort()).toEqual(Object.keys(texts.en).sort());
		for (const [key, en] of Object.entries(texts.en)) {
			const de = (texts.de as Record<string, string>)[key] ?? "";
			expect(de, key).not.toBe("");
			expect(blanks(de), key).toEqual(blanks(en as string));
		}
	});
});
