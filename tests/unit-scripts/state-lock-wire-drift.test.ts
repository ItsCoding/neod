import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// wire-root.sh does from outside what stage 58 does on the running host (the conversion's step 5, MUST-PROVE item 95). They are two copies of one
// list of files: this test fails when stage 58 starts to install a file that wire-root.sh does not know, so the converted host would miss it until
// the next `neo install`.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
const read = (rel: string) => readFileSync(join(INSTALL, rel), "utf8");

/** The names of the files a script takes from install/state-lock, install/units and install/bin, variable parts as `$`. */
function sources(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of text.matchAll(
		/(state-lock|units|bin)\/([A-Za-z0-9._$-]+)/g,
	)) {
		const [, dir, name] = m as unknown as [string, string, string];
		if (dir === "state-lock" && (name === "state-lock" || name.endsWith("/")))
			continue;
		out.add(`${dir}/${name.replace(/\$\{?[A-Za-z_]+\}?/g, "$")}`);
	}
	// the loops `for x in a.sh b.list ...; do`
	for (const m of text.matchAll(
		/for \w+ in ((?:[a-z0-9-]+\.(?:sh|list|conf) ?)+);/g,
	)) {
		for (const name of (m[1] as string).trim().split(/\s+/))
			out.add(`state-lock/${name}`);
	}
	return out;
}

describe("wire-root.sh and stage 58 install the same files", () => {
	const stage = sources(read("stages/58-state-lock.sh"));
	const wire = sources(read("tools/state-lock/wire-root.sh"));

	test("every state-lock file, unit-folder and bin that stage 58 installs is in wire-root.sh", () => {
		const real = [...stage].filter((s) =>
			/^(state-lock\/[a-z0-9-]+\.(sh|list|conf)|state-lock\/[a-z-]*\$\.conf|bin\/neo-unlock)$/.test(
				s,
			),
		);
		expect(real.length).toBeGreaterThanOrEqual(9);
		const missing = real.filter((s) => !wire.has(s));
		expect(missing).toEqual([]);
	});

	test("the unit files come from the same list, NEO_STATE_LOCK_UNITS of lib.sh", () => {
		expect(read("stages/58-state-lock.sh")).toContain("$NEO_STATE_LOCK_UNITS");
		expect(read("tools/state-lock/wire-root.sh")).toContain(
			"$NEO_STATE_LOCK_UNITS",
		);
	});

	test("the drop-ins have the names stage 58 gives them", () => {
		const s58 = read("stages/58-state-lock.sh");
		const wireText = read("tools/state-lock/wire-root.sh");
		for (const name of [
			"60-neo-state-paths.conf",
			"51-neo-dns-handover.conf",
			"61-neo-unlock-dns.conf",
			"50-neo-health.conf",
			"53neo-state-lock",
		]) {
			expect(s58).toContain(name);
			expect(wireText).toContain(name);
		}
	});

	test("the lock units that stage 58 enables are the ones wire-root.sh enables", () => {
		const s58 = read("stages/58-state-lock.sh");
		const wireText = read("tools/state-lock/wire-root.sh");
		const units = [
			"neo-unlock-open.socket",
			"neo-unlock-web.service",
			"neo-dns-locked-lan.service",
			"neo-dns-locked-ts.service",
		];
		for (const u of units) {
			expect(s58).toContain(u);
			expect(wireText).toContain(u);
		}
	});
});
