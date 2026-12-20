// The App Store as a user of this code would see it, built from the public source repositories and printed per category.
// A developer report only, for the sanity pass on categories and grouping. Each source is checked out as data.
//
//   node apps/server/dist/catalog/census.js <out.md>

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type CatalogApp,
	type CatalogKey,
	CatalogSource,
	type CatalogSummary,
	STORE_CATEGORIES,
} from "@neo/shared";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { spawnGit } from "../git/git.js";
import { activeSources, fetchCoolify, fetchSource } from "./fetch.js";
import {
	type CatalogDeps,
	type CatalogList,
	CatalogService,
} from "./service.js";

const offers = (app: CatalogSummary, source: CatalogSource): boolean =>
	app.source === source ||
	(app.choices?.some((c) => c.source === source) ?? false);

/** The list as markdown: tiles per category and per source, every tile, and every group. */
export function formatCensus(
	list: CatalogList,
	get: (key: CatalogKey) => CatalogApp,
): string {
	const tiles = [...list.apps].sort((a, b) => a.name.localeCompare(b.name));
	const inCategory = (id: string) => tiles.filter((t) => t.category === id);
	const out = [
		"## Categories",
		"",
		"| Category | Label | Tiles |",
		"|---|---|---:|",
		...STORE_CATEGORIES.map(
			(c) => `| ${c.id} | ${c.label} | ${inCategory(c.id).length} |`,
		),
		"",
		"## Sources",
		"",
		"| Source | Tiles |",
		"|---|---:|",
		...CatalogSource.options.map(
			(s) => `| ${s} | ${tiles.filter((t) => offers(t, s)).length} |`,
		),
		"",
		"## Tiles",
	];
	for (const category of STORE_CATEGORIES) {
		const apps = inCategory(category.id);
		if (!apps.length) continue;
		out.push("", `### ${category.label} (${apps.length})`, "");
		for (const tile of apps) {
			const app = get(tile.key);
			const image = app.services.find(
				(s) => s.name === app.web?.service,
			)?.image;
			const others = (tile.choices ?? [])
				.map((c) => c.key)
				.filter((key) => key !== tile.key);
			out.push(
				`- ${tile.name} · ${tile.key} · ${app.web ? `${image ?? "no image"}:${app.web.port}` : "no web"}${others.length ? ` · also: ${others.join(", ")}` : ""}`,
			);
		}
	}
	out.push("", "## Groups", "");
	for (const tile of tiles)
		if (tile.choices)
			out.push(
				`- ${tile.name}: ${tile.choices.map((c) => `${c.key} (${c.setup})`).join(", ")}`,
			);
	return out.join("\n") + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = process.argv[2];
	if (!out) {
		console.error("usage: node apps/server/dist/catalog/census.js <out.md>");
		process.exit(2);
	}
	const work = realpathSync(mkdtempSync(join(tmpdir(), "neo-census-")));
	const db = openDb(":memory:");
	runMigrations(db);
	const at = { dir: join(work, "catalog"), exec: spawnGit, mock: false };
	const service = new CatalogService({
		db,
		clock: Date.now,
		fetch: (signal) => fetchCoolify({ ...at, signal }),
		additional: Object.fromEntries(
			activeSources.flatMap((source) =>
				source === "coolify"
					? []
					: [
							[
								source,
								(signal: AbortSignal) => fetchSource(source, { ...at, signal }),
							],
						],
			),
		) as CatalogDeps["additional"],
		icon: async () => null,
		onError: (error) =>
			console.error(error instanceof Error ? error.message : "failed"),
	});
	try {
		const { stale } = await service.refresh();
		if (stale) console.error(stale);
		const list = service.list();
		writeFileSync(
			out,
			formatCensus(list, (key) => service.get(key)),
		);
		console.log(`${list.apps.length} tiles written to ${out}`);
	} finally {
		await service.stop();
		db.$client.close();
		rmSync(work, { recursive: true, force: true });
	}
}
