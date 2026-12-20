import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// install/apt/neo-apt-upgrade-list.sh runs as root from neo-apt-upgrade-list.service: it upgrades the packages of a list
// file and nothing else. It checks every name, simulates first, and refuses when the simulation shows a removal. A package
// that needs a new package or a package outside the list is held back (one-by-one simulation) and the rest is installed;
// what stays must be clean. The tests run it with a fake apt-get (NEO_APT_GET) that prints a canned simulation and records
// its argv.

const SCRIPT = fileURLToPath(
	new URL("../../install/apt/neo-apt-upgrade-list.sh", import.meta.url),
);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-upgrade-list-"));
	const fake = join(dir, "apt-get");
	writeFileSync(
		fake,
		`#!/bin/bash
printf '%s\\n' "$*" >> "${dir}/argv.log"
case " $* " in
  *" -s "*)
    key=""; seen=0
    for a in "$@"; do
      if [ "$seen" = 1 ]; then if [ -n "$key" ]; then key="$key"_"$a"; else key="$a"; fi; fi
      if [ "$a" = install ]; then seen=1; fi
    done
    if [ -f "${dir}/sim-$key.txt" ]; then cat "${dir}/sim-$key.txt"; exit 0; fi
    cat "${dir}/simulation.txt"; exit "$(cat "${dir}/sim-exit" 2>/dev/null || echo 0)" ;;
esac
exit "$(cat "${dir}/run-exit" 2>/dev/null || echo 0)"
`,
	);
	chmodSync(fake, 0o755);
	writeFileSync(join(dir, "argv.log"), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SIM_OK = `Reading package lists...
Building dependency tree...
Inst curl [8.14.1-1] (8.14.1-2 Debian-Security:13/stable-security [amd64])
Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
Conf curl (8.14.1-2 Debian-Security:13/stable-security [amd64])
Conf libssl3t64 (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])
`;

/** `single`: the simulation of a run for exactly these packages (key: the names joined by `_`); the rest gets `simulation`. */
function run(
	list: string | null,
	simulation = SIM_OK,
	single: Record<string, string> = {},
) {
	if (list !== null) writeFileSync(join(dir, "upgrade-list.txt"), list);
	writeFileSync(join(dir, "simulation.txt"), simulation);
	for (const [key, text] of Object.entries(single))
		writeFileSync(join(dir, `sim-${key}.txt`), text);
	const out = spawnSync("bash", [SCRIPT, join(dir, "upgrade-list.txt")], {
		encoding: "utf8",
		env: { PATH: "/usr/bin:/bin", NEO_APT_GET: join(dir, "apt-get") },
	});
	return {
		code: out.status,
		out: out.stdout + out.stderr,
		argv: readFileSync(join(dir, "argv.log"), "utf8")
			.split("\n")
			.filter(Boolean),
	};
}

const COMMON =
	"-q --no-remove --no-install-recommends --only-upgrade -o DPkg::Lock::Timeout=300 -o APT::Color=0 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

describe("neo-apt-upgrade-list.sh", () => {
	test("when all is well it simulates, then installs with the exact argv", () => {
		const r = run("curl\nlibssl3t64\n");
		expect(r.code).toBe(0);
		expect(r.argv).toEqual([
			`-s ${COMMON} install curl libssl3t64`,
			`-y ${COMMON} install curl libssl3t64`,
		]);
	});

	test("it refuses a removal, and installs nothing", () => {
		const r = run("curl\nlibssl3t64\n", `${SIM_OK}Remv libfoo [1.0]\n`);
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/^neo-refused: .*remove/m);
		expect(r.argv).toHaveLength(1);
		expect(r.argv[0]).toMatch(/^-s /);
	});

	test("I-N3: a package that would install a new package is held back with that reason; when nothing is left nothing is installed", () => {
		const r = run(
			"curl\n",
			"Inst curl [8.14.1-1] (8.14.1-2 Debian:13.1/stable [amd64])\nInst libnew (1.0 Debian:13.1/stable [amd64])\n",
		);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(
			/^neo-held-back: curl because it would install a new package$/m,
		);
		expect(r.out).toMatch(/^neo-nothing-installed$/m);
		expect(r.argv.some((a) => a.startsWith("-y "))).toBe(false);
	});

	// A Debian kernel ABI bump: the meta package linux-image-amd64 upgrades only together with a new package
	// (linux-image-6.12.41-amd64, an Inst without the old version in brackets). That package is held back, the rest installs.
	const kernelInst = (name: string, old: string, to: string) =>
		`Inst ${name} [${old}] (${to} Debian-Security:13/stable-security [amd64])\n`;
	const NEW_KERNEL = `Inst linux-image-6.12.41-amd64 (6.12.41-1 Debian-Security:13/stable-security [amd64])\n`;
	const KERNEL_META = kernelInst("linux-image-amd64", "6.12.38-1", "6.12.41-1");

	test("I-N3: a kernel ABI bump (the meta package needs a new image package) is held back; the other updates are installed", () => {
		const r = run(
			"curl\nlinux-image-amd64\nlibssl3t64\n",
			`${inst("curl")}${KERNEL_META}${NEW_KERNEL}${inst("libssl3t64")}`,
			{
				curl: inst("curl"),
				"linux-image-amd64": `${KERNEL_META}${NEW_KERNEL}`,
				libssl3t64: inst("libssl3t64"),
				curl_libssl3t64: `${inst("curl")}${inst("libssl3t64")}`,
			},
		);
		expect(r.code).toBe(0);
		expect(r.out).not.toMatch(/neo-refused/);
		expect(r.out).toMatch(
			/^neo-held-back: linux-image-amd64 because it would install a new package$/m,
		);
		expect(r.argv.at(-1)).toBe(`-y ${COMMON} install curl libssl3t64`);
		// the new package itself is never installed: it is not named in any real run
		expect(r.argv.some((a) => a.startsWith("-y ") && /6\.12\.41/.test(a))).toBe(
			false,
		);
	});

	test("I-N3: a package that needs the held kernel package is held back with it (to a fixed point)", () => {
		const r = run(
			"curl\nlinux-image-amd64\nlinux-headers-amd64\n",
			`${inst("curl")}${KERNEL_META}${NEW_KERNEL}${inst("linux-headers-amd64")}`,
			{
				curl: inst("curl"),
				"linux-image-amd64": `${KERNEL_META}${NEW_KERNEL}`,
				// the headers meta package only needs the image meta package upgraded: no new package of its own
				"linux-headers-amd64": `${inst("linux-headers-amd64")}${KERNEL_META}`,
			},
		);
		expect(r.code).toBe(0);
		expect(r.argv.at(-1)).toBe(`-y ${COMMON} install curl`);
		expect(r.out).toMatch(
			/^neo-held-back: linux-image-amd64 because it would install a new package$/m,
		);
		expect(r.out).toMatch(
			/^neo-held-back: linux-headers-amd64 needs linux-image-amd64$/m,
		);
	});

	test("I-N3: a new package that the packages that stay still pull in refuses the joint run", () => {
		const r = run(
			"curl\nlibssl3t64\nlinux-image-amd64\n",
			`${inst("curl")}${inst("libssl3t64")}${KERNEL_META}${NEW_KERNEL}`,
			{
				curl: inst("curl"),
				libssl3t64: inst("libssl3t64"),
				"linux-image-amd64": `${KERNEL_META}${NEW_KERNEL}`,
				// each alone is fine, together they pull in a package that is new
				curl_libssl3t64: `${inst("curl")}${inst("libssl3t64")}${NEW_KERNEL}`,
			},
		);
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/^neo-refused: .*new package/m);
		expect(r.argv.some((a) => a.startsWith("-y "))).toBe(false);
	});

	test("I-H1: a package that needs a package outside the list is held back; when nothing is left nothing is installed and the run does not fail", () => {
		const r = run(
			"curl\n",
			"Inst curl [8.14.1-1] (8.14.1-2 Debian:13.1/stable [amd64])\nInst libcurl4t64 [8.14.1-1] (8.14.1-2 Debian:13.1/stable [amd64])\n",
		);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/^neo-held-back: curl needs libcurl4t64$/m);
		expect(r.out).toMatch(/^neo-nothing-installed$/m);
		expect(r.argv.some((a) => a.startsWith("-y "))).toBe(false);
	});

	// Debian: the packages of one source package depend on each other with (= version). systemd is held for a reboot, so the
	// list has libpam-systemd, libnss-systemd and libsystemd-shared but not systemd; apt would upgrade systemd as well.
	const inst = (name: string) =>
		`Inst ${name} [257.7-1] (257.8-1~deb13u1 Debian-Security:13/stable-security [amd64])\n`;
	const SYSTEMD_FAMILY = [
		"curl\nlibpam-systemd\nlibnss-systemd\nlibsystemd-shared\n",
		`${inst("curl")}${inst("libpam-systemd")}${inst("libnss-systemd")}${inst("libsystemd-shared")}${inst("systemd")}`,
	] as const;

	test("I-H1: packages that need a held systemd are held back one by one, the others are installed, and the output says which", () => {
		const r = run(SYSTEMD_FAMILY[0], SYSTEMD_FAMILY[1], {
			curl: inst("curl"),
			"libpam-systemd": `${inst("libpam-systemd")}${inst("libsystemd-shared")}${inst("systemd")}`,
			"libnss-systemd": `${inst("libnss-systemd")}${inst("systemd")}`,
			"libsystemd-shared": `${inst("libsystemd-shared")}${inst("systemd")}`,
		});
		expect(r.code).toBe(0);
		expect(r.argv.at(-1)).toBe(`-y ${COMMON} install curl`);
		const lines = r.out
			.split("\n")
			.filter((l) => l.startsWith("neo-held-back"));
		// each package once at the start and again at the end of the output
		expect(new Set(lines)).toEqual(
			new Set([
				"neo-held-back: libpam-systemd needs systemd",
				"neo-held-back: libnss-systemd needs systemd",
				"neo-held-back: libsystemd-shared needs systemd",
			]),
		);
		expect(lines).toHaveLength(6);
		expect(r.out.trimEnd().split("\n").slice(-3).sort()).toEqual(
			[...new Set(lines)].sort(),
		);
		expect(r.out).not.toMatch(/neo-refused/);
	});

	test("I-H1: a package that needs a package of the list that was dropped is dropped too (to a fixed point)", () => {
		const r = run(
			"curl\nlibfoo\nfoo-tools\nfoo-extras\n",
			`${inst("curl")}${inst("libfoo")}${inst("foo-tools")}${inst("foo-extras")}${inst("foo-core")}`,
			{
				curl: inst("curl"),
				// libfoo needs foo-core (outside the list): dropped
				libfoo: `${inst("libfoo")}${inst("foo-core")}`,
				// foo-tools needs libfoo, which is in the list: only dropped because libfoo is
				"foo-tools": `${inst("foo-tools")}${inst("libfoo")}`,
				// foo-extras needs foo-tools: dropped in the next round
				"foo-extras": `${inst("foo-extras")}${inst("foo-tools")}`,
			},
		);
		expect(r.code).toBe(0);
		expect(r.argv.at(-1)).toBe(`-y ${COMMON} install curl`);
		expect(r.out).toMatch(/^neo-held-back: libfoo needs foo-core$/m);
		expect(r.out).toMatch(/^neo-held-back: foo-tools needs libfoo$/m);
		expect(r.out).toMatch(/^neo-held-back: foo-extras needs foo-tools$/m);
	});

	test("I-H1: a package whose own simulation removes something or fails is held back with the reason, the others go on", () => {
		const r = run("curl\nlibssl3t64\nbad\n", SYSTEMD_FAMILY[1], {
			curl: inst("curl"),
			libssl3t64: inst("libssl3t64"),
			bad: `${inst("bad")}Remv libold [1.0]\n`,
			curl_libssl3t64: `${inst("curl")}${inst("libssl3t64")}`,
		});
		expect(r.code).toBe(0);
		expect(r.out).toMatch(
			/^neo-held-back: bad because it would remove a package$/m,
		);
		expect(r.argv.at(-1)).toBe(`-y ${COMMON} install curl libssl3t64`);
	});

	test("I-H1: what stays is simulated together once more; if that is not clean either the run is refused", () => {
		const r = run(
			"curl\nlibssl3t64\n",
			`${inst("curl")}${inst("libssl3t64")}${inst("libextra")}`,
			{
				// each alone is fine, together they pull something in
				curl: inst("curl"),
				libssl3t64: inst("libssl3t64"),
				curl_libssl3t64: `${inst("curl")}${inst("libssl3t64")}${inst("libextra")}`,
			},
		);
		// the full list is simulated first and has a foreign package, the singles are clean, the joint run is not
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/^neo-refused: .*not in the list/m);
		expect(r.argv.some((a) => a.startsWith("-y "))).toBe(false);
		// full list, curl alone, libssl3t64 alone, the two that stayed
		expect(r.argv.map((a) => a.replace(`${COMMON} install `, ""))).toEqual([
			"-s curl libssl3t64",
			"-s curl",
			"-s libssl3t64",
			"-s curl libssl3t64",
		]);
	});

	test("I-H1: a removal in the full simulation still refuses the whole run at once", () => {
		const r = run(SYSTEMD_FAMILY[0], `${SYSTEMD_FAMILY[1]}Remv libold [1.0]\n`);
		expect(r.code).toBe(3);
		expect(r.out).toMatch(/^neo-refused: .*remove/m);
		expect(r.argv).toHaveLength(1);
	});

	test.each([
		["a new package", "Inst libnew (1.0 Debian:13.1/stable [amd64])\n"],
		[
			"something that is not a package name",
			"Inst Bad_Name [1.0] (1.1 Debian:13.1/stable [amd64])\n",
		],
		[
			"a package outside the list",
			"Inst libother [1.0] (1.1 Debian:13.1/stable [amd64])\n",
		],
	])(
		"M-R4: a removal refuses the whole run wherever apt prints it: after %s",
		(_label, before) => {
			const r = run(
				"curl\n",
				`Inst curl [8.14.1-1] (8.14.1-2 Debian:13.1/stable [amd64])\n${before}Remv libold [1.0]\n`,
			);
			expect(r.code).toBe(3);
			expect(r.out).toMatch(/^neo-refused: .*remove/m);
			expect(r.out).not.toMatch(/neo-nothing-installed/);
			expect(r.argv).toHaveLength(1);
			expect(r.argv[0]).toMatch(/^-s /);
		},
	);

	test.each([
		["an option", "curl\n-y\n"],
		["a name with a blank", "curl\ncurl bash\n"],
		["an uppercase name", "Curl\n"],
		["a wildcard", "lib*\n"],
		["a blank line", "curl\n\nlibssl3t64\n"],
		["a shell word", "curl;id\n"],
		["a command substitution", "curl\n$(id)\n"],
		["a path", "../curl\n"],
		["a name that is too long", `${"a".repeat(121)}\n`],
		["a duplicate", "curl\ncurl\n"],
		["an empty list", ""],
	])(
		"it refuses %s in the list and runs apt-get not at all",
		(_label, list) => {
			const r = run(list);
			expect(r.code).toBe(3);
			expect(r.out).toMatch(/^neo-refused: /m);
			expect(r.argv).toEqual([]);
		},
	);

	test("it refuses a list that is not there", () => {
		const r = run(null);
		expect(r.code).toBe(3);
		expect(r.argv).toEqual([]);
	});

	test("a failing simulation stops the run before the install", () => {
		writeFileSync(join(dir, "sim-exit"), "100");
		const r = run("curl\n", "E: Unable to locate package curl\n");
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("neo-refused");
		expect(r.argv).toHaveLength(1);
	});

	test("a failing install gives its exit status back", () => {
		writeFileSync(join(dir, "run-exit"), "100");
		const r = run("curl\nlibssl3t64\n");
		expect(r.code).toBe(100);
		expect(r.argv).toHaveLength(2);
	});

	test("an architecture-qualified name is accepted and compared as written", () => {
		const r = run(
			"libc6:i386\n",
			"Inst libc6:i386 [2.41-11] (2.41-12 Debian:13.1/stable [i386])\n",
		);
		expect(r.code).toBe(0);
		expect(r.argv[1]).toBe(`-y ${COMMON} install libc6:i386`);
	});
});
