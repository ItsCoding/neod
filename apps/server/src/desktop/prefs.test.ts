import { DEFAULT_DESKTOP_PREFS, DesktopPrefs } from "@neo/shared";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	lenientDesktopPrefs,
	readDesktopPrefs,
	writeDesktopPrefs,
} from "./prefs.js";

// A stored row from before a rule got stricter must lose the entry that breaks the rule, not the owner's whole layout.

const ZERO_WIDTH = `a${String.fromCodePoint(0x200b)}b`;
const folder = (id: string, title: string) => ({ id, title, refs: [] });
const stored = (over: Record<string, unknown>) => ({
	...DEFAULT_DESKTOP_PREFS,
	accent: "violet",
	...over,
});
const withFolders = (folders: unknown[]) => ({
	placement: {
		...DEFAULT_DESKTOP_PREFS.placement,
		dock: ["builtin:docker"],
		drawer: { order: [], folders },
	},
});

describe("lenientDesktopPrefs", () => {
	test("an override with a title that breaks the plain-text rule is dropped, the others and everything else stay", () => {
		const prefs = lenientDesktopPrefs(
			stored({
				overrides: {
					"builtin:docker": { title: ZERO_WIDTH },
					"builtin:machines": { title: "VMs", hidden: true },
					"app:abc": { hidden: true },
				},
			}),
		);
		expect(Object.keys(prefs.overrides).sort()).toEqual([
			"app:abc",
			"builtin:machines",
		]);
		expect(prefs.overrides["builtin:machines"]?.title).toBe("VMs");
		expect(prefs.accent).toBe("violet");
	});

	test("an override under a key that is not an app ref is dropped too", () => {
		const prefs = lenientDesktopPrefs(
			stored({
				overrides: { nope: { hidden: true }, "app:abc": { hidden: true } },
			}),
		);
		expect(Object.keys(prefs.overrides)).toEqual(["app:abc"]);
		expect(prefs.accent).toBe("violet");
	});

	test("a drawer folder with a bad title is dropped, the other folders and the dock stay", () => {
		const prefs = lenientDesktopPrefs(
			stored(
				withFolders([
					folder("f1", "Tools"),
					folder("f2", ZERO_WIDTH),
					folder("f3", "Media"),
					folder("f4", ZERO_WIDTH),
				]),
			),
		);
		expect(prefs.placement.drawer.folders.map((f) => f.id)).toEqual([
			"f1",
			"f3",
		]);
		expect(prefs.placement.dock).toEqual(["builtin:docker"]);
		expect(prefs.accent).toBe("violet");
	});

	test("anything else that does not validate still reads as the defaults", () => {
		expect(
			lenientDesktopPrefs(
				stored({
					accent: "#ff0000",
					overrides: { "app:abc": { title: ZERO_WIDTH } },
				}),
			),
		).toEqual(DEFAULT_DESKTOP_PREFS);
		expect(lenientDesktopPrefs("not an object")).toEqual(DEFAULT_DESKTOP_PREFS);
		expect(lenientDesktopPrefs(null)).toEqual(DEFAULT_DESKTOP_PREFS);
		expect(lenientDesktopPrefs({ extra: true })).toEqual(DEFAULT_DESKTOP_PREFS);
	});

	test("a row stored before the phone dock existed still reads, with the default phone dock", () => {
		const { phoneDock: _none, ...old } = stored({
			overrides: { "app:abc": { title: "NAS" } },
		});
		const prefs = lenientDesktopPrefs(old);
		expect(prefs.accent).toBe("violet");
		expect(prefs.overrides["app:abc"]?.title).toBe("NAS");
		expect(prefs.phoneDock).toEqual({
			pins: ["builtin:assistant"],
			slots: "auto",
		});
	});

	test("a stored phone dock is kept as it is", () => {
		const phoneDock = { pins: ["builtin:docker", "svc:abc123"], slots: 6 };
		expect(lenientDesktopPrefs(stored({ phoneDock })).phoneDock).toEqual(
			phoneDock,
		);
	});

	test("a valid value is returned as parsed, nothing is dropped", () => {
		const good = stored({ overrides: { "app:abc": { title: "NAS" } } });
		expect(lenientDesktopPrefs(good)).toEqual(good);
	});
});

describe("the date and time form", () => {
	const fresh = () => {
		const db = openDb(":memory:");
		runMigrations(db);
		return db;
	};
	const rowOf = (db: ReturnType<typeof fresh>, key: string) =>
		db.select().from(setting).where(eq(setting.key, key)).get()?.value;
	const layout = {
		...DEFAULT_DESKTOP_PREFS,
		accent: "violet" as const,
		placement: {
			...DEFAULT_DESKTOP_PREFS.placement,
			desktop: [{ ref: "builtin:files" as const, col: 1, row: 1 }],
		},
		regional: { date: "iso" as const, time: "12h" as const },
	};

	test("is kept in a row of its own, so the preferences row reads with the strict schema without it", () => {
		const db = fresh();
		writeDesktopPrefs(db, layout, 1);
		const without = DesktopPrefs.omit({ regional: true });
		const { regional, ...rest } = layout;
		expect(without.parse(rowOf(db, "desktop"))).toEqual(rest);
		expect(rowOf(db, "desktop.regional")).toEqual(regional);
		expect(readDesktopPrefs(db)).toEqual(layout);
		db.$client.close();
	});

	test("is Automatic where its row is missing or cannot be read, and the layout stays", () => {
		const db = fresh();
		writeDesktopPrefs(db, layout, 1);
		db.update(setting)
			.set({ value: { date: "roman" } })
			.where(eq(setting.key, "desktop.regional"))
			.run();
		expect(readDesktopPrefs(db)).toEqual({
			...layout,
			regional: DEFAULT_DESKTOP_PREFS.regional,
		});
		db.delete(setting).where(eq(setting.key, "desktop.regional")).run();
		expect(readDesktopPrefs(db).regional).toEqual(
			DEFAULT_DESKTOP_PREFS.regional,
		);
		db.$client.close();
	});
});

describe("readDesktopPrefs", () => {
	test("reads the stored row leniently", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		expect(readDesktopPrefs(db)).toEqual(DEFAULT_DESKTOP_PREFS);
		db.insert(setting)
			.values({
				key: "desktop",
				value: stored({
					overrides: {
						"app:abc": { title: ZERO_WIDTH },
						"app:def": { hidden: true },
					},
				}),
				updatedAt: 1,
			})
			.run();
		const prefs = readDesktopPrefs(db);
		expect(Object.keys(prefs.overrides)).toEqual(["app:def"]);
		expect(prefs.accent).toBe("violet");
		db.$client.close();
	});
});
