import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { APT_UNIT_FILES } from "../../apps/server/src/helper/apt.js";

// The eight units neo-helper starts (op apt.*) run apt-get (or needrestart) as root. Their command lines are the whole security
// surface of "update from the panel": they must stay fixed, free of shell and variables, and the helper's table must name
// exactly them. Three lines are pinned word for word because they are not a plain `/usr/bin/<program> <arguments>`:
// the script of the package-list upgrade, the needrestart probe (a shell line that says when needrestart is missing) and
// the restart of what needrestart lists.

const here = (path: string) =>
	fileURLToPath(new URL(`../../install/${path}`, import.meta.url));
const read = (path: string) => readFileSync(here(path), "utf8");

const UNITS = Object.entries(APT_UNIT_FILES);

/** The `ExecStart=` of the units that are not a plain /usr/bin command. */
const PINNED_EXEC: Record<string, string> = {
	"upgrade-list":
		"/usr/share/neo/apt/neo-apt-upgrade-list.sh /var/lib/neo-apt/upgrade-list.txt",
	needrestart:
		"/usr/bin/sh -c 'if test -x /usr/sbin/needrestart; then exec /usr/sbin/needrestart -b -r l; else echo NEEDRESTART-MISSING; fi'",
	"restart-services": "/usr/sbin/needrestart -r a",
};

/** The check's last section: whether a Debian security kernel waits. `-`: a failure there never fails the check. */
const KERNEL_CHECK =
	"ExecStart=-/usr/share/neo/apt/neo-apt-security-kernel.sh check";

describe("the apt units", () => {
	test("the helper's table names exactly the eight unit files that exist", () => {
		expect(UNITS.map(([, file]) => file).sort()).toEqual([
			"neo-apt-check.service",
			"neo-apt-needrestart.service",
			"neo-apt-restart-services.service",
			"neo-apt-security-off.service",
			"neo-apt-security-on.service",
			"neo-apt-simulate.service",
			"neo-apt-upgrade-list.service",
			"neo-apt-upgrade.service",
		]);
		for (const [, file] of UNITS)
			expect(() => read(`units/${file}`)).not.toThrow();
	});

	test.each(UNITS)(
		"%s: oneshot, no [Install], every command is a fixed absolute path without a shell or a variable",
		(unit, file) => {
			const text = read(`units/${file}`);
			expect(text).toMatch(/^Type=oneshot$/m);
			expect(text).toMatch(/^RemainAfterExit=yes$/m);
			expect(text).not.toMatch(/^\[Install\]/m);
			const lines = text
				.split("\n")
				.filter((l) => !l.startsWith("#") && l.trim() !== "");
			const commands = lines.filter((l) => /^Exec(Start|StartPre)=/.test(l));
			expect(commands.length).toBeGreaterThan(0);
			for (const command of commands) {
				const body = command.replace(/^Exec\w+=/, "");
				// the one other line that is no /usr/bin program: the kernel look of the check, pinned word for word
				if (unit === "check" && command === KERNEL_CHECK) continue;
				if (
					command.startsWith("ExecStart=") &&
					PINNED_EXEC[unit] !== undefined
				) {
					expect(body, command).toBe(PINNED_EXEC[unit]);
					continue;
				}
				expect(body, command).toMatch(/^\/usr\/bin\/[a-z-]+( |$)/);
				expect(body, command).not.toMatch(/[$`;|&<>(){}\\]/);
				expect(body, command).not.toMatch(/\b(sh|bash|dash|eval|xargs)\b/);
			}
			// the log of a unit is the one the helper reads: neo-apt-<unit>.log in the fixed directory
			expect(text).toContain(
				`StandardOutput=append:/var/lib/neo-apt/neo-apt-${unit}.log`,
			);
			expect(text).toContain(
				`ExecStartPre=/usr/bin/truncate -s 0 /var/lib/neo-apt/neo-apt-${unit}.log`,
			);
		},
	);

	test("the upgrade never removes anything or adds packages: `upgrade` only, --no-remove, old configuration kept", () => {
		const text = read("units/neo-apt-upgrade.service");
		const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
		expect(exec).toMatch(/ upgrade$/);
		expect(exec).toContain("--no-remove");
		expect(exec).toContain("--force-confold");
		expect(exec).toContain("--force-confdef");
		expect(text).not.toMatch(
			/^[^#]*(dist-upgrade|full-upgrade|autoremove|purge| remove )/m,
		);
		expect(exec).not.toContain(" -s ");
	});

	test("the simulation changes nothing (-s) and the check only lists", () => {
		const simulate = read("units/neo-apt-simulate.service");
		expect(simulate).toMatch(/^ExecStart=\/usr\/bin\/apt-get -s /m);
		const check = read("units/neo-apt-check.service");
		const execs = check.split("\n").filter((l) => l.startsWith("ExecStart="));
		const aptCalls = execs.filter((l) => l.includes("apt-get"));
		expect(aptCalls).toHaveLength(3);
		expect(aptCalls[0]).toMatch(/ update$/);
		expect(aptCalls[1]).toContain(" -s ");
		expect(aptCalls[2]).toContain("--print-uris");
		// the markers neo parses are written in this order
		expect(
			execs
				.filter((l) => l.includes("echo") || l === KERNEL_CHECK)
				.map((l) => l.replace("ExecStart=/usr/bin/echo ", "")),
		).toEqual([
			'"== update =="',
			'"== simulate =="',
			'"== uris =="',
			'"== kernel =="',
			KERNEL_CHECK,
			'"== end =="',
		]);
	});

	test("the security toggle copies the one fixed file and the off unit removes only that file", () => {
		const on = read("units/neo-apt-security-on.service");
		expect(on).toContain(
			"ExecStart=/usr/bin/install -m 0644 -o root -g root -- /usr/share/neo/apt/52neo-security-updates /etc/apt/apt.conf.d/52neo-security-updates",
		);
		// installs only that package, and removes nothing while it does
		expect(on).toMatch(
			/apt-get .* install --no-remove --no-install-recommends unattended-upgrades\n/,
		);
	});

	test("off does not delete the file: it replaces it with the fixed off file, so the package's own 20auto-upgrades cannot keep upgrades running", () => {
		const off = read("units/neo-apt-security-off.service");
		expect(off).toContain(
			"ExecStart=/usr/bin/install -m 0644 -o root -g root -- /usr/share/neo/apt/52neo-security-updates.off /etc/apt/apt.conf.d/52neo-security-updates",
		);
		expect(off).not.toMatch(/\brm\b/);
		const file = read("apt/52neo-security-updates.off")
			.split("\n")
			.filter((l) => !l.startsWith("//"))
			.join("\n")
			.trim();
		expect(file).toBe('APT::Periodic::Unattended-Upgrade "0";');
		// it must sort after the package's own 20auto-upgrades to win
		expect("52neo-security-updates" > "20auto-upgrades").toBe(true);
	});

	test("stage 69 installs every unit and the configuration file", () => {
		const stage = read("stages/69-apt.sh");
		for (const [, file] of UNITS)
			expect(stage).toContain(file.replace(".service", ""));
		expect(stage).toContain("52neo-security-updates");
		expect(stage).toContain("52neo-security-updates.off");
		expect(stage).toContain("install -d -m 0755 -o root -g root");
	});
});

describe("the units of auto-update (host)", () => {
	/** The settings of a unit without its comments (the comments explain what is not set). */
	const text = (unit: string) =>
		read(`units/neo-apt-${unit}.service`)
			.split("\n")
			.filter((l) => !l.startsWith("#"))
			.join("\n");
	const execStarts = (unit: string) =>
		text(unit)
			.split("\n")
			.filter((l) => l.startsWith("ExecStart="));

	test("the package-list upgrade has one ExecStart, with the script and the list file; needrestart is told not to restart services during it", () => {
		expect(execStarts("upgrade-list")).toEqual([
			`ExecStart=${PINNED_EXEC["upgrade-list"]}`,
		]);
		expect(text("upgrade-list")).toMatch(
			/^Environment=.*NEEDRESTART_SUSPEND=1/m,
		);
		expect(text("upgrade-list")).toMatch(
			/^Environment=.*DEBIAN_FRONTEND=noninteractive/m,
		);
		expect(text("upgrade-list")).toMatch(/^TimeoutStartSec=2h$/m);
		// no environment of the caller: NEO_APT_GET is for tests only
		expect(text("upgrade-list")).not.toContain("NEO_APT_GET");
	});

	test("the list unit runs needrestart in batch mode (it only prints); the restart unit does not: `-b` makes needrestart print and restart nothing (C-1)", () => {
		expect(execStarts("needrestart")).toEqual([
			`ExecStart=${PINNED_EXEC.needrestart}`,
		]);
		expect(execStarts("restart-services")).toEqual([
			`ExecStart=${PINNED_EXEC["restart-services"]}`,
		]);
		// needrestart's source: `if($opt_b) { print "NEEDRESTART-SVC: ..."; next; }` comes before the restart code
		const restart = execStarts("restart-services").join("\n");
		expect(restart).not.toMatch(/\s-b\b/);
		expect(restart).not.toMatch(/--batch/);
		expect(restart).toMatch(/needrestart -r a$/);
		// NEEDRESTART_SUSPEND is not set where needrestart has to do its work: it is the switch of needrestart's own hook
		for (const unit of ["needrestart", "restart-services"])
			expect(text(unit)).not.toContain("NEEDRESTART_SUSPEND");
	});

	test("the script is root's, uses only fixed paths and writes nothing of its own", () => {
		const script = read("apt/neo-apt-upgrade-list.sh");
		expect(script.startsWith("#!/bin/bash\n")).toBe(true);
		expect(script).toContain("set -euo pipefail");
		expect(script).toContain("APT_GET=${NEO_APT_GET:-/usr/bin/apt-get}");
		// no eval, no command taken from the list
		expect(script).not.toMatch(/\beval\b/);
		expect(script).not.toMatch(/\bsh -c\b/);
	});

	test("needrestart is kept from restarting neod itself", () => {
		const conf = read("apt/needrestart-neo.conf");
		const code = conf
			.split("\n")
			.filter((l) => !l.trim().startsWith("#"))
			.join("\n");
		expect(code).toMatch(
			/\$nrconf\{override_rc\}\{qr\(\^neo[^)]*\)\}\s*=\s*0;/,
		);
	});

	test("a restart that really restarts must not touch containers: Docker stacks are updated by their own pipeline (C-1)", () => {
		const code = read("apt/needrestart-neo.conf")
			.split("\n")
			.filter((l) => !l.trim().startsWith("#"))
			.join("\n");
		expect(code).toMatch(/\$nrconf\{override_cont\}\{qr\(\.\*\)\}\s*=\s*0;/);
	});

	test("stage 69 installs the script, the needrestart configuration and the private bundle folder", () => {
		const stage = read("stages/69-apt.sh");
		expect(stage).toContain("neo-apt-upgrade-list.sh");
		expect(stage).toContain("needrestart-neo.conf");
		expect(stage).toContain("/etc/needrestart/conf.d");
		expect(stage).toContain("NEO_APT_BUNDLES=/var/lib/neo-apt/auto-update");
		expect(stage).toContain(
			'install -d -m 0700 -o root -g root "$NEO_APT_BUNDLES"',
		);
		expect(stage).toContain('chmod 0700 "$NEO_APT_BUNDLES"');
	});

	test("needrestart's configuration is installed whether or not needrestart is there yet, so a later install of it honours it (M-6)", () => {
		const stage = read("stages/69-apt.sh");
		// the folder is made (root 0755), not waited for
		expect(stage).toContain(
			'install -d -m 0755 -o root -g root "$NEO_NEEDRESTART_CONF_DIR"',
		);
		// and the file is not behind a test of the folder
		expect(stage).not.toMatch(/if \[ -d "\$NEO_NEEDRESTART_CONF_DIR" \]/);
		// verify checks it on every host, uninstall takes the folder away again when it is empty
		expect(read("verify.sh")).not.toMatch(
			/if \[ -d \/etc\/needrestart\/conf\.d \]/,
		);
		expect(read("verify.sh")).toContain(
			"/etc/needrestart/conf.d/neo.conf is missing",
		);
		expect(read("uninstall.sh")).toMatch(
			/rmdir [^\n]*\/etc\/needrestart\/conf\.d/,
		);
	});

	test("the helper may write into /var/lib/neo-apt, and nothing wider", () => {
		const unit = read("units/neo-helper.service");
		const paths = /^ReadWritePaths=(.*)$/m.exec(unit)?.[1]?.split(" ") ?? [];
		expect(paths).toContain("-/var/lib/neo-apt");
		expect(paths).not.toContain("/var/lib");
		expect(paths).not.toContain("/var");
	});

	test("verify, uninstall and the tarball list know the new files", () => {
		for (const unit of ["upgrade-list", "needrestart", "restart-services"]) {
			expect(read("verify.sh")).toContain(`neo-apt-${unit}`);
			expect(read("uninstall.sh")).toContain(`neo-apt-${unit}`);
			expect(read("release/verify-tarball.sh")).toContain(
				`install/units/neo-apt-${unit}.service`,
			);
		}
		const tarball = read("release/verify-tarball.sh");
		expect(tarball).toContain("install/apt/neo-apt-upgrade-list.sh");
		expect(tarball).toContain("install/apt/needrestart-neo.conf");
		expect(read("verify.sh")).toContain("/var/lib/neo-apt/auto-update");
	});
});

describe("the automatic security updates file", () => {
	const text = read("apt/52neo-security-updates");
	const code = text
		.split("\n")
		.filter((l) => !l.startsWith("//"))
		.join("\n");
	test("allows the Debian-Security origin only, after clearing the package's own lists", () => {
		expect(code).toContain("#clear Unattended-Upgrade::Allowed-Origins;");
		expect(code).toContain("#clear Unattended-Upgrade::Origins-Pattern;");
		const patterns = [...code.matchAll(/"(origin=[^"]+)"/g)].map((m) => m[1]);
		expect(patterns.length).toBeGreaterThan(0);
		for (const pattern of patterns)
			expect(pattern).toContain("label=Debian-Security");
		expect(code.indexOf("#clear")).toBeLessThan(
			code.indexOf("Origins-Pattern {"),
		);
	});
	test("never reboots by itself and never removes packages", () => {
		expect(code).toContain('Unattended-Upgrade::Automatic-Reboot "false";');
		for (const key of [
			"Remove-Unused-Dependencies",
			"Remove-New-Unused-Dependencies",
			"Remove-Unused-Kernel-Packages",
		])
			expect(code).toContain(`Unattended-Upgrade::${key} "false";`);
		expect(code).not.toContain('Automatic-Reboot "true"');
	});
	test("keeps Docker, containerd and Tailscale out as defence in depth, and does not hold back libvirt, qemu or systemd", () => {
		const blacklist = /Package-Blacklist\s*\{([^}]*)\}/.exec(code)?.[1] ?? "";
		for (const name of ["docker-ce", "containerd.io", "tailscale"])
			expect(blacklist).toContain(`"${name}"`);
		for (const name of ["libvirt", "qemu", "systemd"])
			expect(blacklist).not.toContain(name);
	});
	test("sorts after the package's own 50unattended-upgrades", () => {
		expect("52neo-security-updates" > "50unattended-upgrades").toBe(true);
	});
});
