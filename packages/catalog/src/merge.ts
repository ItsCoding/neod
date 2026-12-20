import { type CatalogApp, catalogRepository, compareSetups } from "@neo/shared";
import { setupsOf } from "./setups.js";

/**
 * An official template comes before a community one, unless it needs manual setup and the community one does not. Within
 * that: level first, then fewer permissions, then the source's priority (0 to 8): each step is worth more than all the
 * steps below it (a level step is 100, permissions 10, priority at most 8; a community template costs 500, which is more
 * than the whole inner range of an official one that does not need manual setup, and manual setup costs 1000, which is
 * more than a community template plus the inner range).
 */
function score(a: CatalogApp) {
	const { kind, priority } = catalogRepository(a.source);
	return (
		Number(a.level === "manual") * 1000 +
		Number(kind === "community") * 500 +
		["guided", "basic", "manual"].indexOf(a.level) * 100 +
		Number(a.extraPermissions) * 10 +
		priority
	);
}

/**
 * The templates of one app together, best ranked first (that one is preselected). A template joins the first group whose
 * members all share its base id or base name and which has no template of its source with its setup.
 */
export function rankedGroups(apps: CatalogApp[], setups = setupsOf(apps)) {
	const setupOf = (app: CatalogApp) => {
		const setup = setups.get(app.key);
		if (!setup) throw Error(`no setup for ${app.key}`);
		return setup;
	};
	const sorted = [...apps].sort(
		(a, b) =>
			score(a) - score(b) ||
			compareSetups(setupOf(a).setup, setupOf(b).setup) ||
			a.key.localeCompare(b.key),
	);
	const groups: CatalogApp[][] = [];
	// Every member has to match, so the first one does: the groups to look at are found by its base id and base name.
	const byBase = new Map<string, number[]>();
	for (const app of sorted) {
		const { baseId, baseName, setup } = setupOf(app);
		const bases = [baseId && `id:${baseId}`, baseName && `name:${baseName}`];
		const match = bases
			.flatMap((base) => byBase.get(base) ?? [])
			.sort((a, b) => a - b)
			.map((i) => groups[i] as CatalogApp[])
			.find((group) =>
				group.every((other) => {
					const s = setupOf(other);
					return (
						((baseId !== "" && s.baseId === baseId) ||
							(baseName !== "" && s.baseName === baseName)) &&
						!(other.source === app.source && s.setup === setup)
					);
				}),
			);
		if (match) {
			match.push(app);
			continue;
		}
		for (const base of bases)
			if (base) byBase.set(base, [...(byBase.get(base) ?? []), groups.length]);
		groups.push([app]);
	}
	return groups;
}
