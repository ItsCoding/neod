import { spawnSync } from "node:child_process";
import {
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getentStub } from "../plugin/getent-stub.js";
import { ARM_SCRIPT } from "./arm-script.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

let home: string;
let arm: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "cv-arm-"));
	arm = join(home, ".local/state/neo/claude/approve/arm");
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function sh(args: string[], env: Record<string, string> = {}) {
	return spawnSync("/bin/sh", ["-c", ARM_SCRIPT, "neo-script", ...args], {
		env: {
			PATH: `${getentStub(home, home)}:/usr/bin:/bin`,
			HOME: home,
			...env,
		},
		encoding: "utf8",
		timeout: 20_000,
	});
}
const files = () => (existsSync(arm) ? readdirSync(arm).sort() : []);
/** Everything under the home folder, to prove nothing else was written. */
const tree = (dir = home): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.name.startsWith(".getent-bin")
			? []
			: entry.isDirectory()
				? [path, ...tree(path)]
				: [path];
	});

describe("ARM_SCRIPT", () => {
	it("syncs and disarms, with 700 directories", () => {
		expect(sh(["sync", A]).status).toBe(0);
		expect(files()).toEqual([A]);
		expect(sh(["sync", B]).status).toBe(0);
		expect(files()).toEqual([B]);
		expect(sh(["sync", A, B, C]).status).toBe(0);
		expect(files()).toEqual([A, B, C]);
		expect(sh(["disarm", B]).status).toBe(0);
		expect(files()).toEqual([A, C]);
		expect(sh(["sync"]).status).toBe(0);
		expect(files()).toEqual([]);
		const base = join(home, ".local/state/neo/claude");
		for (const dir of [
			join(home, ".local/state/neo"),
			base,
			join(base, "approve"),
			arm,
		])
			expect(statSync(dir).mode & 0o777, dir).toBe(0o700);
		sh(["sync", A]);
		expect(statSync(join(arm, A)).mode & 0o777).toBe(0o600);
		for (const op of ["arm", "rm", "", "SYNC"]) {
			expect(sh([op, A]).status, op).toBe(2);
		}
		expect(sh([]).status).toBe(2);
		// syncing away files a former neo left, planted files included
		writeFileSync(join(arm, "planted"), "");
		expect(sh(["sync", A]).status).toBe(0);
		expect(files()).toEqual([A]);
	});

	it("refuses anything that is not a lowercase UUID and touches nothing outside its directory", () => {
		const before = tree();
		for (const bad of [
			"../../x",
			A.toUpperCase().replace(/[0-9]/g, "A"),
			`${A}0`,
			A.slice(1),
			"$(id)",
			"`id`",
			`${A};id`,
			"",
			"a b",
			"-rf",
			"----------------------------------",
		])
			for (const op of ["sync", "disarm"])
				expect(sh([op, bad]).status, `${op} ${bad}`).toBe(2);
		expect(sh(["sync", A, "../../x"]).status).toBe(2);
		expect(sh(["disarm"]).status).toBe(2);
		expect(sh(["disarm", A, B]).status).toBe(2);
		const many = Array.from(
			{ length: 65 },
			(_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`,
		);
		expect(sh(["sync", ...many]).status).toBe(2);
		expect(tree()).toEqual(before);
		expect(sh(["sync", ...many.slice(0, 64)]).status).toBe(0);
		expect(files()).toHaveLength(64);
	});

	it("uses the passwd home, not HOME, and never makes a missing one", () => {
		const elsewhere = join(home, "elsewhere");
		mkdirSync(elsewhere);
		expect(sh(["sync", A], { HOME: elsewhere }).status).toBe(0);
		expect(files()).toEqual([A]);
		expect(existsSync(join(elsewhere, ".local"))).toBe(false);
		// a passwd home that does not exist is a failure, and nothing is made for it
		const none = sh(["sync", A], {
			PATH: `${getentStub(home, join(home, "no-such-home"))}:/usr/bin:/bin`,
		});
		expect(none.status).toBe(3);
		expect(existsSync(join(home, "no-such-home"))).toBe(false);
	});
});
