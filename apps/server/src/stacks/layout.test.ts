import { describe, expect, test } from "vitest";
import { composeProjectOf, isInside, stackLayout } from "./layout.js";

const roots = { projects: "/srv/stacks", state: "/var/lib/neo/stacks" };
const id = "abcdefghij12";

describe("stackLayout", () => {
	test("an inline stack lives under the projects root, its generated files under the state root", () => {
		const l = stackLayout(roots, {
			id,
			name: "jellyfin",
			source: { kind: "inline" },
		});
		expect(l).toEqual({
			projectDir: "/srv/stacks/jellyfin",
			composeDir: "/srv/stacks/jellyfin",
			composeFile: "/srv/stacks/jellyfin/compose.yaml",
			neoDir: `/var/lib/neo/stacks/${id}`,
			override: `/var/lib/neo/stacks/${id}/override.yaml`,
			frozen: `/var/lib/neo/stacks/${id}/frozen.json`,
			frozenEnv: `/var/lib/neo/stacks/${id}/frozen.env`,
			frozenNext: `/var/lib/neo/stacks/${id}/frozen.next.json`,
			overrideNext: `/var/lib/neo/stacks/${id}/override.next.yaml`,
			frozenEnvNext: `/var/lib/neo/stacks/${id}/frozen.next.env`,
			deployed: `/var/lib/neo/stacks/${id}/deployed.yaml`,
			deployedNext: `/var/lib/neo/stacks/${id}/deployed.next.yaml`,
			deployedOverride: `/var/lib/neo/stacks/${id}/deployed-override.yaml`,
			deployedOverrideNext: `/var/lib/neo/stacks/${id}/deployed-override.next.yaml`,
			runningCommit: `/var/lib/neo/stacks/${id}/running.commit`,
			runningCommitNext: `/var/lib/neo/stacks/${id}/running.next.commit`,
			stackEnv: `/var/lib/neo/stacks/${id}/stack.env`,
			secretsEnv: `/var/lib/neo/stacks/${id}/secrets.env`,
			dotEnv: "/srv/stacks/jellyfin/.env",
			gitDir: null,
		});
	});

	test("a directory stack is the owner's folder", () => {
		const l = stackLayout(roots, {
			id,
			name: "nextcloud",
			source: {
				kind: "directory",
				path: "/srv/apps/nc",
				composeFile: "docker-compose.yml",
			},
		});
		expect(l.projectDir).toBe("/srv/apps/nc");
		expect(l.composeFile).toBe("/srv/apps/nc/docker-compose.yml");
		expect(l.dotEnv).toBe("/srv/apps/nc/.env");
	});

	test("a git stack's compose file is inside the checkout", () => {
		const l = stackLayout(roots, {
			id,
			name: "tracker",
			source: {
				kind: "git",
				url: "ssh://git@github.com/example/tracker",
				branch: "main",
				composePath: "deploy/compose.yaml",
				auth: "deployKey",
				allowLan: false,
			},
		});
		expect(l.composeFile).toBe("/srv/stacks/tracker/deploy/compose.yaml");
		// G1-6b: git's own folder is in neo's state, out of reach of a bind of the project folder
		expect(l.gitDir).toBe(`/var/lib/neo/stacks/${id}/git`);
	});

	const git = (composePath: string) => ({
		id,
		name: "news",
		source: {
			kind: "git" as const,
			url: "ssh://git@github.com/example/news",
			branch: "main",
			composePath,
			auth: "none" as const,
			allowLan: false,
		},
	});

	test("a git compose file in a subfolder makes that folder Compose's project directory, and the .env's place", () => {
		const l = stackLayout(roots, git("deploy/neo/compose.yaml"));
		expect(l.projectDir).toBe("/srv/stacks/news");
		expect(l.composeDir).toBe("/srv/stacks/news/deploy/neo");
		expect(l.dotEnv).toBe("/srv/stacks/news/deploy/neo/.env");
		expect(composeProjectOf("news", l, () => false).directory).toBe(
			"/srv/stacks/news/deploy/neo",
		);
	});

	test("a git compose file at the root changes nothing: its folder is the checkout", () => {
		const l = stackLayout(roots, git("compose.yaml"));
		expect(l.composeDir).toBe(l.projectDir);
		expect(l.dotEnv).toBe("/srv/stacks/news/.env");
		const p = composeProjectOf("news", l, (path) => path.endsWith("/.env"));
		expect(p.directory).toBe("/srv/stacks/news");
		expect(p.envFiles[0]).toBe("/srv/stacks/news/.env");
	});

	test("the project's .env is looked up in the compose file's folder; a deployed stack runs its frozen model from there too", () => {
		const l = stackLayout(roots, git("deploy/neo/compose.yaml"));
		const only = (path: string) => path === "/srv/stacks/news/deploy/neo/.env";
		expect(composeProjectOf("news", l, only).envFiles[0]).toBe(
			"/srv/stacks/news/deploy/neo/.env",
		);
		// the checkout root's own .env is not the project's
		expect(
			composeProjectOf("news", l, (p) => p === "/srv/stacks/news/.env")
				.envFiles,
		).toEqual([l.stackEnv, l.secretsEnv]);
		const frozen = composeProjectOf("news", l, (p) => p === l.frozen);
		expect(frozen.files).toEqual([l.frozen, l.override]);
		expect(frozen.directory).toBe("/srv/stacks/news/deploy/neo");
	});

	test("inline and directory stacks keep the project folder as Compose's project directory", () => {
		const inline = stackLayout(roots, {
			id,
			name: "web",
			source: { kind: "inline" },
		});
		expect(inline.composeDir).toBe(inline.projectDir);
		const dir = stackLayout(roots, {
			id,
			name: "nc",
			source: {
				kind: "directory",
				path: "/srv/apps/nc",
				composeFile: "docker-compose.yml",
			},
		});
		expect(dir.composeDir).toBe("/srv/apps/nc");
		expect(dir.dotEnv).toBe("/srv/apps/nc/.env");
	});

	test("a name cannot escape the projects root", () => {
		for (const name of ["..", "../x", "a/b", "a b", "-a", "/etc", "x\u0000"])
			expect(
				() => stackLayout(roots, { id, name, source: { kind: "inline" } }),
				name,
			).toThrow();
	});

	test("an id cannot escape the state root", () => {
		for (const bad of ["..", "../../etc", "a/b", "", "ABCDEFGHIJ12"])
			expect(() =>
				stackLayout(roots, {
					id: bad,
					name: "okay",
					source: { kind: "inline" },
				}),
			).toThrow();
	});

	test("the git compose path cannot escape the checkout", () => {
		for (const composePath of [
			"../c.yaml",
			"/etc/x.yaml",
			"a/../../c.yaml",
			"a/./b.yaml",
		])
			expect(() =>
				stackLayout(roots, {
					id,
					name: "tracker",
					source: {
						kind: "git",
						url: "ssh://git@github.com/example/tracker",
						branch: "main",
						composePath,
						auth: "none",
						allowLan: false,
					},
				}),
			).toThrow();
	});
});

describe("isInside", () => {
	test("is true for the root itself and its children only", () => {
		expect(isInside("/srv", "/srv")).toBe(true);
		expect(isInside("/srv", "/srv/a/b")).toBe(true);
		expect(isInside("/srv", "/srvx")).toBe(false);
		expect(isInside("/srv", "/srv/../etc")).toBe(false);
		expect(isInside("/srv/a", "/srv")).toBe(false);
	});
});
