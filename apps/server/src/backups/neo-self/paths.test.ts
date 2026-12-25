import { NEO_SELF_CONTENTS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	neoSelfPathsFromEnv,
	restoredPathOf,
	SELF_MOUNTS,
	SELF_TREE,
} from "./paths.js";

describe("what a backup of neod mounts", () => {
	test("covers exactly the included entries of NEO_SELF_CONTENTS (a drift fails here)", () => {
		const included = NEO_SELF_CONTENTS.included.map((c) => c.id).sort();
		const mounted = [...new Set(SELF_MOUNTS.map((m) => m.content))].sort();
		expect(mounted).toEqual(included);
	});

	test("mounts nothing of what the contents list leaves out", () => {
		const left = new Set<string>(NEO_SELF_CONTENTS.excluded.map((c) => c.id));
		for (const mount of SELF_MOUNTS)
			expect(left.has(mount.content)).toBe(false);
	});

	test("every mount has its own id and its own place below /neo-self", () => {
		expect(new Set(SELF_MOUNTS.map((m) => m.id)).size).toBe(SELF_MOUNTS.length);
		expect(new Set(SELF_MOUNTS.map((m) => m.target)).size).toBe(
			SELF_MOUNTS.length,
		);
		for (const mount of SELF_MOUNTS)
			expect(mount.target.startsWith(`${SELF_TREE}/`)).toBe(true);
		// no mount sits inside another: restic reads each as its own path
		for (const a of SELF_MOUNTS)
			for (const b of SELF_MOUNTS)
				if (a !== b) expect(b.target.startsWith(`${a.target}/`)).toBe(false);
	});

	test("the database and the vault key are required, everything else is optional", () => {
		expect(SELF_MOUNTS.filter((m) => m.required).map((m) => m.id)).toEqual([
			"database",
			"vault-key",
		]);
	});

	test("a restored tree keeps the snapshot's own paths below the folder it was restored into", () => {
		const database = SELF_MOUNTS.find((m) => m.id === "database");
		expect(restoredPathOf("/s/20261215-0230", database as never)).toBe(
			"/s/20261215-0230/neo-self/database",
		);
	});
});

describe("neoSelfPathsFromEnv", () => {
	test("the defaults are those of main.ts", () => {
		expect(neoSelfPathsFromEnv({})).toMatchObject({
			db: "/var/lib/neo/neo.db",
			secretKey: "/var/lib/neo/secret.key",
			stagingRoot: "/var/lib/neo/staging",
			restoredRoot: "/var/lib/neo/restored",
			stacksRoot: "/srv/stacks",
			stacksState: "/var/lib/neo/stacks",
			wallpaperDir: "/var/lib/neo/desktop/wallpaper",
			iconsDir: "/var/lib/neo/desktop/icons",
			notesDir: "/var/lib/neo/notes",
			memoryRestoredDir: "/var/lib/neo/memory-restored",
			envFile: "/etc/neo/neo.env",
		});
	});

	test("the environment overrides them", () => {
		expect(
			neoSelfPathsFromEnv({
				NEO_DB: "/x/neo.db",
				NEO_STACKS_ROOT: "/x/stacks",
			}),
		).toMatchObject({ db: "/x/neo.db", stacksRoot: "/x/stacks" });
	});
});
