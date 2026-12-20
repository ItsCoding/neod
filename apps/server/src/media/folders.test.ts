import { describe, expect, test } from "vitest";
import {
	extOf,
	inOwnFolder,
	isTvVersionFile,
	isTvVersionName,
	isVideoName,
	stemOf,
	tvTargetName,
	tvVersionName,
} from "./folders.js";

describe("isVideoName", () => {
	test.each([
		["Dune.mkv", true],
		["Dune.MKV", true],
		["Dune.Mp4", true],
		["a.m4v", true],
		["a.webm", true],
		["a.avi", true],
		["a.mov", true],
		["a.ts", true],
		[".Dune.mkv", false],
		[".Dune - TV.mkv.part", false],
		["Dune.mkv.part", false],
		["Dune.srt", false],
		["Dune", false],
		["mkv", false],
		[".mkv", false],
	])("%s -> %s", (name, expected) => {
		expect(isVideoName(name)).toBe(expected);
	});
});

test("extOf and stemOf", () => {
	expect(extOf("A.B.MKV")).toBe(".mkv");
	expect(stemOf("A.B.mkv")).toBe("A.B");
	expect(extOf(".hidden")).toBe("");
	expect(stemOf("noext")).toBe("noext");
});

describe("the TV-version name", () => {
	test.each([
		"Dune (2021)",
		"It's a Wonderful Life",
		'Say "Cheese"',
		"Amélie (2001)",
		"-rf",
		"日本語 (2020)",
		"Dune 2.0 (2024)",
	])("round trip for %s", (folder) => {
		const name = tvVersionName(folder);
		expect(name).toBe(`${folder} - TV.mkv`);
		expect(isTvVersionName(name, folder)).toBe(true);
		expect(isTvVersionName(`${folder}.mkv`, folder)).toBe(false);
		expect(isTvVersionName(name, `${folder}x`)).toBe(false);
	});
	test("an empty folder name never matches", () => {
		expect(isTvVersionName(" - TV.mkv", "")).toBe(false);
	});
});

describe("inOwnFolder", () => {
	test("the movie, a 4K version and a remux in their own folder", () => {
		const f = "Dune (2021)";
		expect(inOwnFolder("Dune (2021).mkv", f, ["Dune (2021).mkv"])).toBe(true);
		expect(
			inOwnFolder("Dune (2021) - 4K.mkv", f, [
				"Dune (2021) - 4K.mkv",
				"Dune (2021) - TV.mkv",
			]),
		).toBe(true);
		expect(
			inOwnFolder("Dune (2021) [Remux].mkv", f, [
				"Dune (2021) [Remux].mkv",
				"Dune (2021).en.srt",
				"Dune (2021)-poster.jpg",
			]),
		).toBe(true);
	});
	test("a movie in a shared folder is loose", () => {
		expect(inOwnFolder("Dune (2021).mkv", "movies", ["Dune (2021).mkv"])).toBe(
			false,
		);
	});
	test("a folder with a different movie next to it is not an own folder", () => {
		expect(
			inOwnFolder("Dune (2021).mkv", "Dune (2021)", [
				"Dune (2021).mkv",
				"Arrival (2016).mkv",
			]),
		).toBe(false);
	});
	test("a name that merely starts with the folder name is not the same movie", () => {
		expect(
			inOwnFolder("Dune (2021)x.mkv", "Dune (2021)", ["Dune (2021)x.mkv"]),
		).toBe(false);
	});
	test("non-video siblings do not matter", () => {
		expect(
			inOwnFolder("Dune (2021).mkv", "Dune (2021)", [
				"Dune (2021).mkv",
				"notes.txt",
				"Arrival.nfo",
			]),
		).toBe(true);
	});
	test("an empty folder name is never an own folder", () => {
		expect(inOwnFolder(".mkv", "", [])).toBe(false);
	});
});

describe("tvTargetName and isTvVersionFile", () => {
	test("a movie in its own folder gets the folder's TV name, a loose one its own", () => {
		expect(
			tvTargetName("Dune (2021) - 4K.mkv", "Dune (2021)", [
				"Dune (2021) - 4K.mkv",
			]),
		).toBe("Dune (2021) - TV.mkv");
		expect(
			tvTargetName("Dune (2021).mkv", "movies", [
				"Dune (2021).mkv",
				"Arrival.mkv",
			]),
		).toBe("Dune (2021) - TV.mkv");
	});
	test("a TV version is recognised by the folder name or by a sibling movie", () => {
		const own = ["Dune (2021).mkv", "Dune (2021) - TV.mkv"];
		expect(isTvVersionFile("Dune (2021) - TV.mkv", "Dune (2021)", own)).toBe(
			true,
		);
		expect(isTvVersionFile("Dune (2021).mkv", "Dune (2021)", own)).toBe(false);
		const loose = ["Dune (2021).mkv", "Dune (2021) - TV.mkv", "Arrival.mkv"];
		expect(isTvVersionFile("Dune (2021) - TV.mkv", "movies", loose)).toBe(true);
		expect(isTvVersionFile("Arrival.mkv", "movies", loose)).toBe(false);
		// a file that merely ends in " - TV.mkv" with no movie of that name next to it is a movie
		expect(isTvVersionFile("Show - TV.mkv", "movies", ["Show - TV.mkv"])).toBe(
			false,
		);
	});
});
