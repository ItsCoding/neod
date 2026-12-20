import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Every perl the machine-side scripts run (the hook, its ping check, the status probe) must run on a Debian 13 machine that
// has only `perl-base`: no `Time::HiRes` (it is in `perl`, not in `perl-base`, and every event then fell to the
// spool while the card still said "socket"). The list is what `dpkg -L perl-base` shows on debian:trixie-slim; the container
// run of the hook is the proof. Adding a module here means checking it against that package list first.
const PERL_BASE = new Set([
	"strict",
	"warnings",
	"Fcntl",
	"Cwd", // `dpkg -L perl-base` on debian:trixie-slim: Cwd.pm and auto/Cwd/Cwd.so (checked for the symlink resolution of 1.2.1)
	"POSIX",
	"Socket",
	"IO::Handle",
	"IO::Select",
	"IO::Socket",
	"IO::Socket::UNIX",
]);

const here = join(dirname(fileURLToPath(import.meta.url)), "..");
const sources = [
	...readdirSync(here)
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
		.filter((f) => f !== "bundle.gen.ts")
		.map((f) => join(here, f)),
	...readdirSync(join(here, "plugin"))
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
		.filter((f) => f !== "bundle.gen.ts" && f !== "perl-stub.ts")
		.map((f) => join(here, "plugin", f)),
	...readdirSync(join(here, "plugin", "hooks"))
		.filter((f) => f.endsWith(".sh"))
		.map((f) => join(here, "plugin", "hooks", f)),
];

/**
 * The code of every `perl ... -e '<code>'` or `-e "<code>"` in a file, and the modules of every `perl -MModule` flag (all of them on
 * a line, not only the first; `-M-Module` and `-mModule` too).
 */
function perlCode(text: string): { code: string[]; flags: string[] } {
	const code = [
		...text.matchAll(/\bperl\b[^\n'"]*?-e\s*'([^']*)'/g),
		...text.matchAll(/\bperl\b[^\n'"]*?-e\s*"((?:[^"\\]|\\.)*)"/g),
	].map((m) => m[1] as string);
	const flags: string[] = [];
	for (const line of text.matchAll(/\bperl\b[^\n]*/g))
		for (const m of (line[0] as string).matchAll(
			/(?:^|\s)-[Mm]-?(\w+(?:::\w+)*)/g,
		))
			flags.push(m[1] as string);
	return { code, flags };
}

const modulesOf = (code: string) =>
	[...code.matchAll(/\b(?:use|require)\s+([A-Za-z_]\w*(?:::\w+)*)/g)].map(
		(m) => m[1] as string,
	);

describe("the perl of the machine-side scripts runs on perl-base", () => {
	const found = sources.flatMap((file) => {
		const { code, flags } = perlCode(readFileSync(file, "utf8"));
		return [
			...code.flatMap((c) => modulesOf(c).map((m) => ({ file, module: m }))),
			...flags.map((m) => ({ file, module: m })),
		];
	});

	it("finds the perl of the hook, the ping check and the approve hook (so this test cannot pass on nothing)", () => {
		const files = new Set(found.map((f) => f.file.split("/").pop()));
		expect(files).toContain("neo-event.sh");
		expect(files).toContain("neo-approve.sh");
		expect(files).toContain("events-socket.ts");
		expect(files).toContain("remote-paths.ts");
	});

	it("names no module outside the perl-base list", () => {
		const outside = found.filter((f) => !PERL_BASE.has(f.module));
		expect(outside).toEqual([]);
	});

	it("the finder sees every -M of a line and a double-quoted -e (it is a check only if it can fail)", () => {
		const seen = perlCode(
			[
				"perl -MIO::Socket::UNIX -MTime::HiRes -e1",
				'perl -e "use File::Temp; print 1" x',
				"perl -e 'use POSIX; use Fcntl'",
			].join("\n"),
		);
		expect(seen.flags).toEqual(["IO::Socket::UNIX", "Time::HiRes"]);
		expect(seen.code.flatMap(modulesOf).sort()).toEqual([
			"Fcntl",
			"File::Temp",
			"POSIX",
		]);
	});

	it("does not use Time::HiRes anywhere, in any form", () => {
		for (const file of sources)
			expect(readFileSync(file, "utf8"), file).not.toMatch(/Time::HiRes/);
	});

	it("the ping check runs the very perl of the hook, so the card cannot say socket for a hook that cannot deliver", () => {
		const snippet = (file: string) => {
			const first = perlCode(readFileSync(file, "utf8")).code[0] as string;
			return first
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean)
				.join("\n");
		};
		expect(snippet(join(here, "events-socket.ts"))).toBe(
			snippet(join(here, "plugin", "hooks", "neo-event.sh")),
		);
	});
});
