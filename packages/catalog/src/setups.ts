// One app, several templates: `gitea-with-postgresql` is a setup of `gitea`. A template is a setup when its id or its
// name says so and the base is real: a template of that name exists, or at least two templates share the base.
// Ids and names come from the catalogs and are untrusted: split with plain string calls and linear expressions only.

import { type CatalogApp, type CatalogKey, STANDARD_SETUP } from "@neo/shared";

const WITH = "-with-";
const WITHOUT_DATABASE = "-without-database";

/** Words a label does not get by upper-casing the first letter. */
const WORDS = new Map([
	["and", "and"],
	["postgres", "PostgreSQL"],
	["postgresql", "PostgreSQL"],
	["mariadb", "MariaDB"],
	["mysql", "MySQL"],
	["sqlite", "SQLite"],
	["mongodb", "MongoDB"],
	["s3", "S3"],
	["clamav", "ClamAV"],
	["ai", "AI"],
	["webui", "WebUI"],
	["openlitespeed", "OpenLiteSpeed"],
]);

export const normal = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Lower case, `-` between the words. */
const slugOf = (s: string) =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

/** `<base>-with-<x>` or `<base>-without-database`; null for anything else. */
export function splitSetup(
	slug: string,
): { base: string; label: string } | null {
	if (slug.endsWith(WITHOUT_DATABASE)) {
		const base = slug.slice(0, -WITHOUT_DATABASE.length);
		return base ? { base, label: "Without database" } : null;
	}
	const at = slug.indexOf(WITH);
	if (at < 1) return null;
	const parts = slug
		.slice(at + WITH.length)
		.split(WITH)
		.map((part) =>
			part
				.split("-")
				.filter(Boolean)
				.map((w) => WORDS.get(w) ?? w[0]?.toUpperCase() + w.slice(1))
				.join(" "),
		);
	if (parts.some((part) => !part)) return null;
	return { base: slug.slice(0, at), label: parts.join(" and ") };
}

export interface Setup {
	/** The id of the app this is a setup of, only letters and digits. */
	baseId: string;
	/** The same from the name. */
	baseName: string;
	/** The name to show for the group. */
	title: string;
	/** `Standard` for the plain template. */
	setup: string;
}

/** The name up to its first word `with` or `without`. */
function beforeWith(name: string): string {
	const at = name.search(/(?<![a-z0-9])with(?:out)?(?![a-z0-9])/i);
	let end = at < 0 ? name.length : at;
	while (end > 0 && " -_(".includes(name.charAt(end - 1))) end--;
	return name.slice(0, end) || name;
}

/** The name without what it says in parentheses at its end (`Plex (LinuxServer.io)`): a group is named after the app. */
function withoutSuffix(name: string): string {
	if (!name.endsWith(")")) return name;
	let open = 0;
	for (let at = name.length - 1; at >= 0; at--) {
		if (name[at] === ")") open++;
		else if (name[at] === "(" && --open === 0)
			return name.slice(0, at).trimEnd() || name;
	}
	return name;
}

type Named = Pick<CatalogApp, "key" | "appId" | "name">;

export function setupsOf(apps: readonly Named[]): Map<CatalogKey, Setup> {
	const rows = apps.map((app) => {
		const id = slugOf(app.appId);
		const name = slugOf(app.name);
		return {
			app,
			id,
			name,
			byId: splitSetup(id),
			byName: splitSetup(name),
		};
	});
	const existing = new Set(
		apps.flatMap((app) => [normal(app.appId), normal(app.name)]),
	);
	/** The bases that count: of a template that exists, or of two different ids (or names). */
	const counting = (
		slug: (row: (typeof rows)[number]) => string,
		split: (row: (typeof rows)[number]) => { base: string } | null,
	) => {
		const slugs = new Map<string, Set<string>>();
		for (const row of rows) {
			const base = normal(split(row)?.base ?? "");
			if (!base) continue;
			const seen = slugs.get(base) ?? new Set();
			slugs.set(base, seen.add(slug(row)));
		}
		return new Set(
			[...slugs]
				.filter(([base, seen]) => existing.has(base) || seen.size > 1)
				.map(([base]) => base),
		);
	};
	const ids = counting(
		(r) => r.id,
		(r) => r.byId,
	);
	const names = counting(
		(r) => r.name,
		(r) => r.byName,
	);
	return new Map(
		rows.map(({ app, byId, byName }) => {
			const id = byId && ids.has(normal(byId.base)) ? byId : null;
			const name = byName && names.has(normal(byName.base)) ? byName : null;
			return [
				app.key,
				{
					baseId: normal(id?.base ?? app.appId),
					baseName: normal(name?.base ?? app.name),
					title: withoutSuffix(name ? beforeWith(app.name) : app.name),
					setup: id?.label ?? name?.label ?? STANDARD_SETUP,
				},
			];
		}),
	);
}

/** What `isDuplicate` compares against: the base ids and base names of the known templates. */
export function knownBases(apps: readonly Named[]): Set<string> {
	const known = new Set(
		[...setupsOf(apps).values()].flatMap((s) => [s.baseId, s.baseName]),
	);
	known.delete("");
	return known;
}

/** Whether a template is a known app, or a setup of one. */
export function isDuplicate(
	app: Pick<CatalogApp, "appId" | "name">,
	known: ReadonlySet<string>,
): boolean {
	return [app.appId, app.name].some(
		(text) =>
			known.has(normal(text)) ||
			known.has(normal(splitSetup(slugOf(text))?.base ?? "")),
	);
}
