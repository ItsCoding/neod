import type { CatalogApp, CatalogKey, CatalogSummary } from "@neo/shared";
import { expect, test } from "vitest";
import { formatCensus } from "./census.js";

const choice = (key: string, source: "runtipi" | "coolify") => ({
	key,
	source,
	level: "basic" as const,
	extraPermissions: false,
	unmaintained: false,
	setup: "Standard",
});

const summary = (
	key: string,
	name: string,
	o: Partial<CatalogSummary> = {},
): CatalogSummary => ({
	key,
	source: key.split(".")[0] as CatalogSummary["source"],
	name,
	summary: "",
	category: "productivity",
	icon: null,
	level: "basic",
	extraPermissions: false,
	unmaintained: false,
	tags: [],
	firstSeen: 0,
	isNew: false,
	installed: false,
	...o,
});

const manifest = (image: string | null, port: number): CatalogApp =>
	({
		services: image ? [{ name: "web", image, ports: [port] }] : [],
		web: image ? { service: "web", port } : null,
	}) as CatalogApp;

const images: Record<string, CatalogApp> = {
	"coolify.notes": manifest("acme/notes:1", 80),
	"runtipi.gitea": manifest("gitea/gitea:1.22", 3000),
	"coolify.worker": manifest(null, 0),
};

test("prints the categories, the sources, the tiles and the groups", () => {
	const out = formatCensus(
		{
			apps: [
				summary("coolify.notes", "Notes"),
				summary("runtipi.gitea", "Gitea", {
					choices: [
						choice("runtipi.gitea", "runtipi"),
						choice("coolify.gitea", "coolify"),
					],
				}),
				summary("coolify.worker", "Worker", { category: "other" }),
			],
			updatedAt: null,
			stale: null,
			failed: [],
			featured: [],
			starters: [],
			refreshing: false,
		},
		(key: CatalogKey) => images[key] as CatalogApp,
	);
	expect(out).toContain("| productivity | Productivity | 2 |");
	expect(out).toContain("| ai | AI | 0 |");
	expect(out).toContain("| coolify | 3 |");
	expect(out).toContain("| runtipi | 1 |");
	expect(out).toContain("| umbrel | 0 |");
	expect(out).toContain("### Productivity (2)");
	expect(out).toContain(
		"- Gitea · runtipi.gitea · gitea/gitea:1.22:3000 · also: coolify.gitea",
	);
	expect(out).toContain("- Notes · coolify.notes · acme/notes:1:80");
	expect(out).toContain("- Worker · coolify.worker · no web");
	expect(out).toContain(
		"- Gitea: runtipi.gitea (Standard), coolify.gitea (Standard)",
	);
	expect(out.indexOf("- Gitea ·")).toBeLessThan(out.indexOf("- Notes ·"));
});
