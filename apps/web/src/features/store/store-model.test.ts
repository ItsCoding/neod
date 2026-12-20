import { STORE_CATEGORIES } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { giteaChoices, NOW, sourceTiles, summary } from "./fixtures";
import {
	badgesOf,
	catalogAge,
	categoriesOf,
	categoryAlias,
	categoryIcon,
	categoryLabel,
	choiceKey,
	newApps,
	otherSources,
	pickApps,
	searchApps,
	setupOptions,
	sourceApps,
	sourceOptions,
	sourcesOf,
} from "./store-model";

const apps = [
	summary("gallery", { tags: ["photo", "backup"] }),
	summary("notes", { category: "productivity", summary: "Write things down" }),
	summary("panel", { category: "monitoring", extraPermissions: true }),
	summary("photon", { isNew: true, firstSeen: NOW - 1000 }),
];
const names = (list: { name: string }[]) => list.map((a) => a.name);

describe("the App Store's lists", () => {
	it("search matches name, summary and tags, names that start with it first", () => {
		expect(names(searchApps(apps, "photo"))).toEqual(["Photon", "Gallery"]);
		expect(names(searchApps(apps, "things DOWN"))).toEqual(["Notes"]);
		expect(names(searchApps(apps, "backup"))).toEqual(["Gallery"]);
		expect(searchApps(apps, "  ")).toBe(apps);
		expect(searchApps(apps, "nothing")).toEqual([]);
	});

	it("counts the categories, the fullest first", () => {
		expect(categoriesOf(apps)).toEqual([
			{ name: "photos", label: "Photos and video", icon: "camera", count: 2 },
			{
				name: "monitoring",
				label: "Monitoring",
				icon: "activity",
				count: 1,
			},
			{
				name: "productivity",
				label: "Productivity",
				icon: "clipboard",
				count: 1,
			},
		]);
		expect(categoryLabel("health-and-fitness")).toBe("Health and fitness");
		expect(categoryLabel("ai")).toBe("AI");
		expect(categoryLabel("data")).toBe("Databases");
		expect(categoryLabel("")).toBe("Other");
		expect(categoryAlias("media")).toBe("photos");
		expect(categoryAlias("ai")).toBe("ai");
	});

	it("gives every store category an icon of its own, and a fallback to one it does not know", () => {
		const icons = STORE_CATEGORIES.map((c) => categoryIcon(c.id));
		expect(new Set(icons.filter((i) => i !== "package")).size).toBe(
			STORE_CATEGORIES.length - 1,
		);
		expect(categoryIcon("other")).toBe("package");
		expect(categoryIcon("something-new")).toBe("package");
	});

	it("lists `other` last, however many apps it holds", () => {
		const many = [
			summary("a", { category: "other" }),
			summary("b", { category: "other" }),
			summary("c", { category: "ai" }),
		];
		expect(categoriesOf(many).map((c) => c.name)).toEqual(["ai", "other"]);
	});

	it("picks a hand-made list in its order and skips what the catalog does not hold", () => {
		expect(
			names(
				pickApps(apps, ["coolify.panel", "coolify.missing", "coolify.gallery"]),
			),
		).toEqual(["Panel", "Gallery"]);
	});

	it("lists the sources with the tiles each offers, the most first", () => {
		expect(sourcesOf(sourceTiles())).toEqual([
			{ name: "coolify", count: 3 },
			{ name: "casaos", count: 1 },
			{ name: "runtipi", count: 1 },
		]);
	});

	it("shows a source's own variant of every tile it offers", () => {
		const list = sourceApps(sourceTiles(), "coolify");
		expect(list.map((a) => [a.key, a.source, a.name])).toEqual([
			["coolify.gitea-with-postgresql", "coolify", "Gitea"],
			["coolify.wordpress-with-mariadb", "coolify", "Wordpress"],
			["coolify.notes", "coolify", "Notes"],
		]);
		expect(sourceApps(sourceTiles(), "umbrel")).toEqual([]);
	});

	it("shows the badges of the source's own template on its page", () => {
		const [gitea] = sourceTiles();
		const choices = gitea?.choices?.map((c) =>
			c.source === "casaos"
				? {
						...c,
						level: "manual" as const,
						extraPermissions: true,
						unmaintained: true,
					}
				: c,
		);
		const tile = summary("gitea", { key: "runtipi.gitea", choices });
		expect(sourceApps([tile], "casaos")[0]).toMatchObject({
			level: "manual",
			extraPermissions: true,
			unmaintained: true,
		});
		expect(sourceApps([tile], "runtipi")[0]).toMatchObject({
			level: "basic",
			extraPermissions: false,
			unmaintained: false,
		});
	});

	it("finds a tile by a setup it offers", () => {
		expect(names(searchApps(sourceTiles(), "gitea postgresql"))).toEqual([
			"Gitea",
		]);
		expect(names(searchApps(sourceTiles(), "without database"))).toEqual([
			"Wordpress",
		]);
	});

	it("counts the other sources of a tile, not its setups", () => {
		const [gitea, wordpress, notes] = sourceTiles();
		expect([gitea, wordpress, notes].map((a) => a && otherSources(a))).toEqual([
			2, 0, 0,
		]);
	});

	it("offers the setups of an app, and the sources that have the chosen one", () => {
		expect(setupOptions(giteaChoices)).toEqual([
			"Standard",
			"PostgreSQL",
			"MySQL",
		]);
		expect(sourceOptions(giteaChoices, "Standard")).toEqual([
			"runtipi",
			"casaos",
		]);
		// the chosen source when it has the setup, else the best one that does
		expect(choiceKey(giteaChoices, "PostgreSQL", "runtipi")).toBe(
			"coolify.gitea-with-postgresql",
		);
		expect(choiceKey(giteaChoices, "Standard", "casaos")).toBe("casaos.gitea");
	});

	it("lists what is new", () => {
		expect(names(newApps(apps))).toEqual(["Photon"]);
	});

	it("says what an app needs", () => {
		expect(
			badgesOf({
				installed: true,
				extraPermissions: true,
				level: "manual",
				unmaintained: false,
			}).map((b) => b.text),
		).toEqual(["Installed", "Extra permissions", "Manual setup"]);
		expect(
			badgesOf(summary("old", { unmaintained: true })).map((b) => b.text),
		).toEqual(["Not maintained"]);
	});

	it("says how old the catalog is", () => {
		const day = 24 * 3600_000;
		expect(catalogAge({ updatedAt: NOW - day, stale: null }, NOW)).toBe(
			"Updated 1 d ago",
		);
		expect(catalogAge({ updatedAt: NOW - 3 * day, stale: "no" }, NOW)).toBe(
			"Last good catalog: 3 d ago",
		);
		expect(catalogAge({ updatedAt: null, stale: null }, NOW)).toBe(
			"Not loaded yet",
		);
	});
});
