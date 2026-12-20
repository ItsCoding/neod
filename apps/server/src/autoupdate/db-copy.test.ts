import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { backupDatabaseCopy } from "./db-copy.js";

let dir: string;
let db: Database.Database;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-db-copy-"));
	db = new Database(join(dir, "neo.db"));
	db.exec("create table t (x integer); insert into t values (1), (2);");
});
afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const copies = () => join(dir, "auto-update", "db");

describe("backupDatabaseCopy", () => {
	test("makes a consistent 0600 copy named after the run, in a 0700 folder", async () => {
		const path = await backupDatabaseCopy(db, copies(), "run-1");
		expect(path).toBe(join(copies(), "run-1.db"));
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(copies()).mode & 0o777).toBe(0o700);
		const copy = new Database(path, { readonly: true });
		expect(copy.prepare("select count(*) as n from t").get()).toEqual({ n: 2 });
		copy.close();
		expect(readdirSync(copies())).toEqual(["run-1.db"]);
	});

	test("keeps the newest five copies, the new one always among them", async () => {
		mkdirSync(copies(), { recursive: true, mode: 0o700 });
		for (let i = 0; i < 7; i += 1) {
			const file = join(copies(), `old-${i}.db`);
			writeFileSync(file, "x");
			const at = new Date(Date.now() - (10 - i) * 60_000);
			utimesSync(file, at, at);
		}
		await backupDatabaseCopy(db, copies(), "new");
		expect(readdirSync(copies()).sort()).toEqual([
			"new.db",
			"old-3.db",
			"old-4.db",
			"old-5.db",
			"old-6.db",
		]);
	});

	test("leaves files that are not copies alone, and no partial file behind", async () => {
		mkdirSync(copies(), { recursive: true, mode: 0o700 });
		writeFileSync(join(copies(), "notes.txt"), "x");
		await backupDatabaseCopy(db, copies(), "run-2");
		expect(readdirSync(copies()).sort()).toEqual(["notes.txt", "run-2.db"]);
	});

	test("a run id that is not a plain name is refused", async () => {
		for (const id of ["", "../x", "a/b", ".hidden", "a b"])
			await expect(backupDatabaseCopy(db, copies(), id)).rejects.toThrow();
	});
});
