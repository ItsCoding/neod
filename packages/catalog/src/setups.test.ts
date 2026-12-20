import type { CatalogSource } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { isDuplicate, knownBases, setupsOf, splitSetup } from "./setups.js";

const app = (
	appId: string,
	name: string,
	source: CatalogSource = "coolify",
) => ({ key: `${source}.${appId}`, appId, name });

describe("splitSetup", () => {
	test.each([
		["gitea-with-postgresql", "gitea", "PostgreSQL"],
		["forgejo-with-runner-with-mysql", "forgejo", "Runner and MySQL"],
		["n8n-with-postgres-and-worker", "n8n", "PostgreSQL and Worker"],
		["ollama-with-open-webui", "ollama", "Open WebUI"],
		["wordpress-without-database", "wordpress", "Without database"],
	])("%s", (slug, base, label) => {
		expect(splitSetup(slug)).toEqual({ base, label });
	});

	test.each([
		"gitea",
		"with-mysql",
		"gitea-with-",
		"-without-database",
		"foo-without-redis",
		"foo-with-constructor-with-",
	])("%s is no setup", (slug) => {
		expect(splitSetup(slug)).toBeNull();
	});

	test("a word that is a property of every object is an ordinary word", () => {
		expect(splitSetup("a-with-constructor")?.label).toBe("Constructor");
	});
});

describe("setupsOf", () => {
	test("setups of a base that exists as a template", () => {
		const setups = setupsOf([
			app("gitea", "Gitea", "runtipi"),
			app("gitea-with-postgresql", "Gitea With Postgresql"),
			app("gitea-with-mysql", "Gitea With Mysql"),
		]);
		expect(setups.get("runtipi.gitea")).toEqual({
			baseId: "gitea",
			baseName: "gitea",
			title: "Gitea",
			setup: "Standard",
		});
		expect(setups.get("coolify.gitea-with-postgresql")).toEqual({
			baseId: "gitea",
			baseName: "gitea",
			title: "Gitea",
			setup: "PostgreSQL",
		});
		expect(setups.get("coolify.gitea-with-mysql")).toMatchObject({
			baseId: "gitea",
			title: "Gitea",
			setup: "MySQL",
		});
	});

	test("two setups make a base without a plain template", () => {
		const setups = setupsOf([
			app("unleash-with-postgresql", "Unleash With Postgresql"),
			app("unleash-without-database", "Unleash Without Database"),
		]);
		expect(setups.get("coolify.unleash-with-postgresql")).toMatchObject({
			baseId: "unleash",
			setup: "PostgreSQL",
			title: "Unleash",
		});
		expect(setups.get("coolify.unleash-without-database")).toMatchObject({
			baseId: "unleash",
			setup: "Without database",
			title: "Unleash",
		});
	});

	test("the same id in two sources is not two setups", () => {
		const setups = setupsOf([
			app("docker-with-compose", "Docker With Compose"),
			app("docker-with-compose", "Docker With Compose", "dokploy"),
		]);
		expect(setups.get("coolify.docker-with-compose")?.setup).toBe("Standard");
	});

	test("a single -with- without a base keeps its name", () => {
		const setups = setupsOf([
			app("pterodactyl-with-wings", "Pterodactyl With Wings"),
			app("pterodactyl-panel", "Pterodactyl Panel"),
		]);
		expect(setups.get("coolify.pterodactyl-with-wings")).toEqual({
			baseId: "pterodactylwithwings",
			baseName: "pterodactylwithwings",
			title: "Pterodactyl With Wings",
			setup: "Standard",
		});
	});

	test("the name says the setup where the id does not", () => {
		const setups = setupsOf([
			app("nextcloud-pg", "Nextcloud with PostgreSQL", "casaos"),
			app("nextcloud", "Nextcloud", "runtipi"),
		]);
		expect(setups.get("casaos.nextcloud-pg")).toEqual({
			baseId: "nextcloudpg",
			baseName: "nextcloud",
			title: "Nextcloud",
			setup: "PostgreSQL",
		});
	});

	test.each([
		["Plex (LinuxServer.io)", "Plex"],
		["Plex(Nvidia GPU)", "Plex"],
		["Notes (self hosted (beta))", "Notes"],
		["(Beta)", "(Beta)"],
		["Plex (old) server", "Plex (old) server"],
		["Smile :)", "Smile :)"],
	])("the title of %s is %s", (name, title) => {
		expect(setupsOf([app("x", name)]).get("coolify.x")?.title).toBe(title);
	});

	test("the title ends before the word, without what joined it", () => {
		const setups = setupsOf([
			app("x-pg", "Notes (with PostgreSQL)", "casaos"),
			app("notes", "Notes", "runtipi"),
		]);
		// the name's slug is `notes-with-postgresql`
		expect(setups.get("casaos.x-pg")?.title).toBe("Notes");
	});
});

test("a setup of a known app is a duplicate of it", () => {
	const known = knownBases([
		app("gitea-with-postgresql", "Gitea With Postgresql"),
		app("gitea-with-mysql", "Gitea With Mysql"),
	]);
	expect(isDuplicate({ appId: "gitea", name: "Gitea" }, known)).toBe(true);
	expect(
		isDuplicate(
			{ appId: "gitea-with-sqlite", name: "Gitea With Sqlite" },
			known,
		),
	).toBe(true);
	expect(isDuplicate({ appId: "forgejo", name: "Forgejo" }, known)).toBe(false);
	expect(isDuplicate({ appId: "", name: "漢字" }, knownBases([]))).toBe(false);
});
