import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Milestone AI: 0022 rewrites the old default icon of custom apps (the stored globe) to the favicon marker, once.
const SQL = readFileSync(
	fileURLToPath(
		new URL("../../drizzle/0022_desktop_app_icon_favicon.sql", import.meta.url),
	),
	"utf8",
);

function rows(db: ReturnType<typeof openDb>) {
	return db.$client
		.prepare("select id, icon from desktop_app order by id")
		.all() as { id: string; icon: string }[];
}

describe("migration 0022_desktop_app_icon_favicon", () => {
	test("a stored builtin globe becomes the favicon marker, everything else is left alone, and running it again changes nothing", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const insert = db.$client.prepare(
			"insert into desktop_app (id, title, url, icon, route_id, created_at, updated_at) values (?, 'x', 'http://a.test', ?, null, 1, 1)",
		);
		insert.run("a", JSON.stringify({ kind: "builtin", name: "globe" }));
		insert.run("b", JSON.stringify({ kind: "builtin", name: "server" }));
		insert.run("c", JSON.stringify({ kind: "favicon" }));
		db.$client.exec(SQL);
		const after = rows(db);
		expect(after.map((r) => JSON.parse(r.icon))).toEqual([
			{ kind: "favicon" },
			{ kind: "builtin", name: "server" },
			{ kind: "favicon" },
		]);
		db.$client.exec(SQL);
		expect(rows(db)).toEqual(after);
		db.$client.close();
	});

	test("a database without custom apps migrates", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		expect(rows(db)).toEqual([]);
		db.$client.close();
	});
});
