import { FeatureId } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { parseFeatureList } from "./feature-list.js";

describe("parseFeatureList", () => {
	test("knows the ids of this release, in the order written", () => {
		expect(parseFeatureList("home,machines,updates,activity")).toEqual({
			features: ["home", "machines", "updates", "activity"],
			unknown: [],
		});
	});

	test("drops ids this release does not know instead of failing, and reports them once (a rollback to an older release)", () => {
		const { features, unknown } = parseFeatureList(
			"home,notes,from-the-future,settings,from-the-future,Home",
		);
		expect(features).toEqual(["home", "notes", "settings"]);
		expect(unknown).toEqual(["from-the-future", "Home"]);
	});

	test("an older release that does not know `updates` and `activity` still starts: the same code against a list from this one", () => {
		// the shape of the rollback: every id of a newer list that an older enum lacks lands in `unknown`
		const older = new Set<string>(
			FeatureId.options.filter((id) => id !== "updates" && id !== "activity"),
		);
		const known = parseFeatureList(
			"home,notes,updates,activity",
		).features.filter((id) => older.has(id));
		expect(known).toEqual(["home", "notes"]);
	});

	test("keeps `assistant` (the Assistant feature) in the order written", () => {
		expect(
			parseFeatureList("home,activity,assistant,from-the-future").features,
		).toEqual(["home", "activity", "assistant"]);
	});

	test("blanks, spaces and repeats are ignored; an empty value is an empty list", () => {
		expect(parseFeatureList(" home , ,home,, settings ")).toEqual({
			features: ["home", "settings"],
			unknown: [],
		});
		expect(parseFeatureList("")).toEqual({ features: [], unknown: [] });
	});
});
