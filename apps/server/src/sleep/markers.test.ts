import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Markers } from "./markers.js";

let base: string;
let dir: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-mk-"));
	dir = join(base, "sleep");
});
afterEach(() => {
	chmodSync(base, 0o755);
	rmSync(base, { recursive: true, force: true });
});

test("the folder holds one empty file per sleeping route and nothing else", () => {
	const markers = new Markers(dir);
	expect(markers.sync(new Set(["private:abc", "public:1"]))).toBe(true);
	expect(readdirSync(dir).sort()).toEqual(["private-abc", "public-1"]);
	// Caddy's group reads it
	expect(statSync(dir).mode & 0o777).toBe(0o750);
	expect(statSync(join(dir, "public-1")).mode & 0o777).toBe(0o644);
	expect(statSync(join(dir, "public-1")).size).toBe(0);
	// a wake removes one, a leftover of something else goes
	writeFileSync(join(dir, "stale-route"), "");
	expect(markers.sync(new Set(["public:1"]))).toBe(true);
	expect(readdirSync(dir)).toEqual(["public-1"]);
	expect(markers.sync(new Set())).toBe(true);
	expect(readdirSync(dir)).toEqual([]);
});

test("a marker is readable by Caddy's user whatever umask neod runs with (the unit has UMask 0077)", () => {
	// Caddy's file matcher opens the file: a 0600 file owned by neo is 'not there' for the neo-caddy user
	const before = process.umask(0o077);
	try {
		expect(new Markers(dir).sync(new Set(["private:abc"]))).toBe(true);
	} finally {
		process.umask(before);
	}
	expect(statSync(join(dir, "private-abc")).mode & 0o777).toBe(0o644);
	expect(statSync(dir).mode & 0o777).toBe(0o750);
});

test("a marker that an earlier release made unreadable for Caddy is repaired", () => {
	mkdirSync(dir, { mode: 0o750 });
	writeFileSync(join(dir, "private-abc"), "", { mode: 0o600 });
	chmodSync(join(dir, "private-abc"), 0o600);
	expect(new Markers(dir).sync(new Set(["private:abc"]))).toBe(true);
	expect(statSync(join(dir, "private-abc")).mode & 0o777).toBe(0o644);
});

test("the folder never carries a setgid bit: neod's unit (RestrictSUIDSGID) refuses to set one", () => {
	mkdirSync(dir, { mode: 0o755 });
	chmodSync(dir, 0o2755);
	expect(statSync(dir).mode & 0o2000).toBe(0o2000);
	expect(new Markers(dir).sync(new Set(["public:1"]))).toBe(true);
	expect(statSync(dir).mode & 0o7777).toBe(0o750);
});

test("a folder it cannot make is a failure the caller hears about, and nothing is claimed", () => {
	chmodSync(base, 0o500);
	const markers = new Markers(dir);
	expect(markers.sync(new Set(["private:abc"]))).toBe(false);
	expect(existsSync(dir)).toBe(false);
	chmodSync(base, 0o755);
	expect(markers.sync(new Set(["private:abc"]))).toBe(true);
});

test("a marker that cannot be written or removed is a failure too", () => {
	const markers = new Markers(dir);
	expect(markers.sync(new Set(["private:abc"]))).toBe(true);
	// a name that is a folder cannot be removed as a file, and one that is in the way cannot be written
	mkdirSync(join(dir, "public-1", "inner"), { recursive: true });
	expect(markers.sync(new Set(["private:abc"]))).toBe(false);
	rmSync(join(dir, "public-1"), { recursive: true });
	expect(markers.sync(new Set(["private:abc"]))).toBe(true);
});

test("clear removes the folder, as the uninstaller does", () => {
	const markers = new Markers(dir);
	markers.sync(new Set(["private:abc"]));
	markers.clear();
	expect(existsSync(dir)).toBe(false);
});
