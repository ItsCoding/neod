import { describe, expect, test } from "vitest";
import { type DirEntry, planMove } from "./tidy-plan.js";

const file = (name: string): DirEntry => ({
	name,
	isSymlink: false,
	isDir: false,
});
const dir = (name: string): DirEntry => ({
	name,
	isSymlink: false,
	isDir: true,
});
const link = (name: string): DirEntry => ({
	name,
	isSymlink: true,
	isDir: false,
});

describe("planMove", () => {
	test("the movie and its sidecars move, nothing else", () => {
		const r = planMove("Dune (2021).mkv", [
			file("Dune (2021).mkv"),
			file("Dune (2021).srt"),
			file("Dune (2021).en.forced.srt"),
			file("Dune (2021).nfo"),
			file("Dune (2021)-poster.jpg"),
			file("Dune (2021)-fanart.jpg"),
			file("Arrival (2016).mkv"),
			file("Arrival (2016).srt"),
			file("Dune (2021) extras.txt"),
			dir("Dune (2021)-extras"),
			file("readme.txt"),
		]);
		expect(r).toEqual({
			ok: true,
			targetDir: "Dune (2021)",
			moves: [
				{ from: "Dune (2021).mkv", to: "Dune (2021)/Dune (2021).mkv" },
				{
					from: "Dune (2021)-fanart.jpg",
					to: "Dune (2021)/Dune (2021)-fanart.jpg",
				},
				{
					from: "Dune (2021)-poster.jpg",
					to: "Dune (2021)/Dune (2021)-poster.jpg",
				},
				{
					from: "Dune (2021).en.forced.srt",
					to: "Dune (2021)/Dune (2021).en.forced.srt",
				},
				{ from: "Dune (2021).nfo", to: "Dune (2021)/Dune (2021).nfo" },
				{ from: "Dune (2021).srt", to: "Dune (2021)/Dune (2021).srt" },
			],
		});
	});

	test("a loose movie's TV version moves along, right after the movie, under the same name", () => {
		const r = planMove("Dune (2021).mkv", [
			file("Dune (2021).mkv"),
			file("Dune (2021) - TV.mkv"),
			file("Dune (2021).srt"),
			file("Arrival (2016) - TV.mkv"),
		]);
		expect(r).toEqual({
			ok: true,
			targetDir: "Dune (2021)",
			moves: [
				{ from: "Dune (2021).mkv", to: "Dune (2021)/Dune (2021).mkv" },
				{
					from: "Dune (2021) - TV.mkv",
					to: "Dune (2021)/Dune (2021) - TV.mkv",
				},
				{ from: "Dune (2021).srt", to: "Dune (2021)/Dune (2021).srt" },
			],
		});
	});

	test("a TV version that is a link refuses the move; one that is a folder stays; the match is exact", () => {
		expect(planMove("A.mkv", [file("A.mkv"), link("A - TV.mkv")]).ok).toBe(
			false,
		);
		expect(planMove("A.mkv", [file("A.mkv"), dir("A - TV.mkv")])).toMatchObject(
			{
				ok: true,
				moves: [{ from: "A.mkv", to: "A/A.mkv" }],
			},
		);
		expect(
			planMove("A.mkv", [file("A.mkv"), file("a - tv.mkv")]),
		).toMatchObject({ moves: [{ from: "A.mkv", to: "A/A.mkv" }] });
	});

	test("sidecar matching is case-sensitive", () => {
		const r = planMove("Dune.mkv", [
			file("Dune.mkv"),
			file("dune.srt"),
			file("DUNE.nfo"),
		]);
		expect(r).toMatchObject({
			ok: true,
			moves: [{ from: "Dune.mkv", to: "Dune/Dune.mkv" }],
		});
	});

	test("a movie alone moves alone", () => {
		expect(planMove("A.mp4", [file("A.mp4")])).toEqual({
			ok: true,
			targetDir: "A",
			moves: [{ from: "A.mp4", to: "A/A.mp4" }],
		});
	});

	test.each([
		["a folder with the target name exists", [file("A.mkv"), dir("A")]],
		["a file with the target name exists", [file("A.mkv"), file("A")]],
		["a folder differing only in case exists", [file("A.mkv"), dir("a")]],
		["the movie is a symlink", [link("A.mkv")]],
		["a sidecar is a symlink", [file("A.mkv"), link("A.srt")]],
		[
			"a symlinked folder is a sidecar-named entry",
			[file("A.mkv"), link("A-extras")],
		],
		["another video starts like the movie", [file("A.mkv"), file("A.2.mkv")]],
	])("refused: %s", (_n, siblings) => {
		const r = planMove("A.mkv", siblings);
		expect(r.ok).toBe(false);
		expect(!r.ok && r.reason.length).toBeGreaterThan(5);
	});

	test.each([[".mkv"], ["..mkv"], [".hidden.mkv"]])(
		"refused: unusable stem in %s",
		(name) => {
			expect(planMove(name, [file(name)]).ok).toBe(false);
		},
	);

	test("names with a leading dash, quotes and unicode stay plain data", () => {
		const r = planMove("-rf 'x' \"y\" é.mkv", [file("-rf 'x' \"y\" é.mkv")]);
		expect(r).toEqual({
			ok: true,
			targetDir: "-rf 'x' \"y\" é",
			moves: [
				{
					from: "-rf 'x' \"y\" é.mkv",
					to: "-rf 'x' \"y\" é/-rf 'x' \"y\" é.mkv",
				},
			],
		});
	});
});
