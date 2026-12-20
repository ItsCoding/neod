import type { CatalogApp, CatalogSource } from "@neo/shared";
import { expect, test } from "vitest";
import { convertCoolify } from "./coolify.js";
import { rankedGroups } from "./merge.js";

const a = convertCoolify({
	file: "notes.yaml",
	text: "services: {notes: {image: acme/notes:1}}",
});
if ("skip" in a) throw Error(a.skip);
const b = { ...a, key: "runtipi.notes", source: "runtipi" as const };

/** A template of `source` with Coolify's title-case name. */
const app = (
	appId: string,
	source: CatalogSource = "coolify",
	o: Partial<CatalogApp> = {},
): CatalogApp => ({
	...a,
	key: `${source}.${appId}`,
	source,
	appId,
	name: appId
		.split("-")
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" "),
	...o,
});
const keys = (groups: CatalogApp[][]) =>
	groups.map((group) => group.map((x) => x.key));

test("rank source, permissions and level and retain unrelated apps", () => {
	expect(rankedGroups([a, b])).toEqual([[b, a]]);
	expect(rankedGroups([a, { ...b, extraPermissions: true }])[0]?.[0]).toBe(a);
	expect(
		rankedGroups([a, { ...b, level: "guided", extraPermissions: true }])[0]?.[0]
			?.key,
	).toBe(b.key);
	expect(
		rankedGroups([a, { ...b, name: "Files", appId: "files" }]),
	).toHaveLength(2);
});

test("ranks an official CasaOS repository before a community repository using the same format", () => {
	const casaos = { ...a, key: "casaos.notes", source: "casaos" as const };
	const linuxserver = {
		...a,
		key: "linuxserver.notes",
		source: "linuxserver" as const,
	};
	expect(rankedGroups([linuxserver, casaos])[0]?.map((app) => app.key)).toEqual(
		["casaos.notes", "linuxserver.notes"],
	);
});

test("an official template comes before a community one unless only it needs manual setup", () => {
	const first = (
		official: Partial<CatalogApp>,
		community: Partial<CatalogApp>,
	) =>
		rankedGroups([
			app("notes", "linuxserver", community),
			app("notes", "umbrel", official),
		])[0]?.[0]?.source;
	expect(
		first({ level: "basic", extraPermissions: true }, { level: "guided" }),
	).toBe("umbrel");
	expect(first({ level: "manual" }, { level: "basic" })).toBe("linuxserver");
	expect(first({ level: "manual" }, { level: "manual" })).toBe("umbrel");
});

test("one app is one group whatever image each source ships", () => {
	const image = (i: string) => ({
		services: [{ name: "nextcloud", image: i, ports: [] }],
	});
	expect(
		keys(
			rankedGroups([
				app("nextcloud", "coolify", image("nextcloud:30")),
				app(
					"nextcloud",
					"linuxserver",
					image("lscr.io/linuxserver/nextcloud:latest"),
				),
				app("nextcloud", "runtipi", image("nextcloud:29")),
			]),
		),
	).toEqual([
		["runtipi.nextcloud", "coolify.nextcloud", "linuxserver.nextcloud"],
	]);
});

test("the setups of an app join its group, in the order of the databases", () => {
	expect(
		keys(
			rankedGroups([
				app("gitea-with-mysql"),
				app("gitea-with-mariadb"),
				app("gitea-with-postgresql"),
				app("gitea", "runtipi"),
			]),
		),
	).toEqual([
		[
			"runtipi.gitea",
			"coolify.gitea-with-postgresql",
			"coolify.gitea-with-mariadb",
			"coolify.gitea-with-mysql",
		],
	]);
});

test("the preselection among the setups of one source", () => {
	const ids = [
		"forgejo-with-runner-with-mysql",
		"forgejo-with-runner",
		"forgejo-with-mariadb",
		"forgejo-with-postgresql",
		"forgejo-with-mysql",
		"forgejo",
	];
	const groups = rankedGroups(ids.map((id) => app(id)));
	expect(keys(groups)).toEqual([
		[
			"coolify.forgejo",
			"coolify.forgejo-with-postgresql",
			"coolify.forgejo-with-mariadb",
			"coolify.forgejo-with-mysql",
			"coolify.forgejo-with-runner",
			"coolify.forgejo-with-runner-with-mysql",
		],
	]);
	const first = (o: Record<string, Partial<CatalogApp>>) =>
		rankedGroups(ids.map((id) => app(id, "coolify", o[id])))[0]?.[0]?.key;
	expect(first({ forgejo: { extraPermissions: true } })).toBe(
		"coolify.forgejo-with-postgresql",
	);
	expect(first({ "forgejo-with-mysql": { level: "guided" } })).toBe(
		"coolify.forgejo-with-mysql",
	);
});

test("two templates of one source with the same setup stay apart", () => {
	expect(
		rankedGroups([
			app("nextcloud-with-postgres"),
			app("nextcloud-with-postgresql"),
		]),
	).toHaveLength(2);
});

test("a single -with- template without a base is its own app", () => {
	expect(
		rankedGroups([app("pterodactyl-with-wings"), app("pterodactyl-panel")]),
	).toHaveLength(2);
});

test("unrelated names stay apart", () => {
	expect(rankedGroups([app("notes"), app("files", "runtipi")])).toHaveLength(2);
});

test("fewer permissions rank before any source order, as the docs say", () => {
	const dokploy = {
		...a,
		key: "dokploy.notes",
		source: "dokploy" as const,
		extraPermissions: false,
	};
	const umbrel = {
		...a,
		key: "umbrel.notes",
		source: "umbrel" as const,
		extraPermissions: false,
	};
	const runtipi = { ...b, extraPermissions: true };
	const coolify = { ...a, extraPermissions: true };
	// the lowest priority of all sources, but it asks for more
	expect(
		rankedGroups([runtipi, coolify, dokploy, umbrel])[0]?.map((x) => x.key),
	).toEqual([
		"dokploy.notes",
		"umbrel.notes",
		"runtipi.notes",
		"coolify.notes",
	]);
	// and the level still comes first, whatever the permissions
	expect(
		rankedGroups([dokploy, { ...runtipi, level: "guided" as const }])[0]?.[0]
			?.key,
	).toBe("runtipi.notes");
});
