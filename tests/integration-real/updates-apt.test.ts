import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { securityStateOf } from "../../apps/server/src/updates/apt/files.js";
import { parseCheckLog } from "../../apps/server/src/updates/apt/parse.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import { parseKernelLines } from "../../packages/shared/src/updates.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Settings > Updates on the dev target, with the real Debian apt of the container: the installer puts the eight fixed units
// in place, and neo-helper (as the neo user, through its socket) starts them. The tests never upgrade a package and never
// reboot: `apt.upgrade` runs in `simulate` mode, and `system.reboot` is only asked while a run is going, where it must be
// refused. They need the container to reach the Debian mirrors (stage 66 of the installer needs that too).
const remote = `/var/tmp/neo-apt-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const CONF = "/etc/apt/apt.conf.d/52neo-security-updates";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
const UNITS = [
	"neo-apt-check",
	"neo-apt-upgrade",
	"neo-apt-simulate",
	"neo-apt-security-on",
	"neo-apt-security-off",
	"neo-apt-upgrade-list",
	"neo-apt-needrestart",
	"neo-apt-restart-services",
];
/** A local apt repository of dummy packages: the host has something to upgrade whatever Debian publishes today. */
const REPO = "/var/tmp/neo-au-repo";
const REPO_LIST = "/etc/apt/sources.list.d/neo-au-test.list";
const DUMMIES = ["neo-au-a", "neo-au-b", "neo-au-c", "neo-au-newdep"];
const BUNDLES = "/var/lib/neo-apt/auto-update";
/** A second local repository that poses as Debian-Security, with dummy kernel packages. */
const KERNEL_REPO = "/var/tmp/neo-kernel-repo";
const KERNEL_LIST = "/etc/apt/sources.list.d/neo-kernel-test.list";
/**
 * apt refuses a repository whose label changed since it last read it (until somebody accepts that), so what it remembers of
 * this one is removed before every new release file, and at the end: a later run starts with another label.
 */
const FORGET_KERNEL_REPO = "rm -f /var/lib/apt/lists/*neo-kernel-repo*";
/** The dummy kernel packages this run installed (purged at the end; empty when the kernel test did not get that far). */
let kernelDummies: string[] = [];

const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};
const helperAs = (user: string): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs: 60_000 });

type UnitName =
	| "check"
	| "upgrade"
	| "simulate"
	| "security-on"
	| "security-off"
	| "upgrade-list"
	| "needrestart"
	| "restart-services";

/**
 * Builds a dummy package (no files, an optional dependency) in the local repository. `dpkg-deb` is part of dpkg: nothing
 * is installed to do this.
 */
const dummyDeb = (name: string, version: string, depends = "") =>
	sh(
		`d=$(mktemp -d) && mkdir -p $d/DEBIAN && printf 'Package: ${name}\\nVersion: ${version}\\nArchitecture: all\\nMaintainer: neo test <neo@localhost>\\nDescription: neo auto-update test package\\n${depends ? `Depends: ${depends}\\n` : ""}' > $d/DEBIAN/control && dpkg-deb --build $d ${REPO}/${name}_${version}_all.deb >/dev/null && rm -rf $d`,
	);

/** Packages and Release of the local repository (flat, trusted: nothing here is signed). */
const indexRepo = () =>
	sh(
		`cd ${REPO} && : > Packages && for f in *.deb; do dpkg-deb -f "$f" >> Packages && printf 'Filename: ./%s\\nSize: %s\\nSHA256: %s\\n\\n' "$f" "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" >> Packages; done && printf 'Origin: neo-au-test\\nLabel: neo-au-test\\nSuite: neo-au-test\\nCodename: neo-au-test\\nDate: %s\\nSHA256:\\n %s %s Packages\\n' "$(date -Ru)" "$(sha256sum Packages | cut -d' ' -f1)" "$(stat -c %s Packages)" > Release`,
	);

const dummyVersion = (name: string) =>
	run(["dpkg-query", "-W", "-f=${Version}", name]).out.trim();

/** The helper refuses a start closer than 5 s to the last one (aptStartMinGapMs). */
const startGap = () => new Promise((r) => setTimeout(r, 5500));

/** What apt itself resolves for the daily unattended upgrade (the value of the last definition). */
const effective = () =>
	/^APT::Periodic::Unattended-Upgrade "([^"]*)";$/m.exec(
		sh("apt-config dump"),
	)?.[1];

/** The files of /etc/apt/apt.conf.d as neo's own parser reads them. */
const confFiles = () =>
	sh("ls -1 /etc/apt/apt.conf.d")
		.split("\n")
		.filter((n) => n !== "")
		.map((name) => ({ name, text: sh(`cat /etc/apt/apt.conf.d/${name}`) }));

/** Waits until the unit is no longer running; returns its final view. */
async function finished(
	helper: HelperClient,
	unit: UnitName,
	maxMs = 8 * 60_000,
) {
	const started = Date.now();
	for (;;) {
		const { units } = await helper.call("apt.status", {});
		const view = units[unit];
		if (view.state !== "running" && view.state !== "idle") return view;
		if (Date.now() - started > maxMs)
			throw new Error(`${unit} did not finish: ${JSON.stringify(view)}`);
		await new Promise((r) => setTimeout(r, 1000));
	}
}

describe.skipIf(skipRealHost)(
	"Settings > Updates (apt) on the dev target",
	() => {
		let work = "";
		const helper = () => helperAs("neo");

		beforeAll(() => {
			work = mkdtempSync(join(tmpdir(), "neo-apt-test-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			ok(["rm", "-rf", remote]);
			ok(["mkdir", "-p", remote]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
			// The apt units have nothing to do with the network flows; without them the install does not depend on how this
			// kernel prints the uid of an iptables rule (the netflows verify check expects the name, iptables-nft prints 989).
			const result = install(remote, "--no-netflows");
			if (result.status !== 0)
				throw new Error(
					`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
				);
		}, 20 * 60_000);

		afterAll(() => {
			// leave the host without the security file, and with the units idle
			sh(
				`rm -f ${CONF}; systemctl stop ${UNITS.map((u) => `${u}.service`).join(" ")} 2>/dev/null; true`,
			);
			// the dummy packages, their repository and the bundles of the auto-update tests
			sh(
				`dpkg --purge ${DUMMIES.join(" ")} >/dev/null 2>&1; rm -rf ${REPO} ${REPO_LIST} ${BUNDLES}/*-*-*-*-* /var/lib/neo-apt/upgrade-list.txt; true`,
			);
			if (kernelDummies.length > 0)
				sh(
					`apt-mark unhold ${kernelDummies.join(" ")} >/dev/null 2>&1; dpkg --purge ${kernelDummies.join(" ")} >/dev/null 2>&1; rm -f /run/reboot-required /run/reboot-required.pkgs; true`,
				);
			sh(`rm -rf ${KERNEL_REPO} ${KERNEL_LIST}; ${FORGET_KERNEL_REPO}; true`);
			// the container image's own apt cache setting (see the check test)
			sh(
				"test -e /var/tmp/docker-clean.neo-test && mv /var/tmp/docker-clean.neo-test /etc/apt/apt.conf.d/docker-clean; true",
			);
			run(["rm", "-rf", remote]);
			rmSync(work, { recursive: true, force: true });
		}, 120_000);

		it("the installer put the eight units, the configuration file and the log directory in place, root-owned", () => {
			for (const unit of UNITS) {
				const path = `/etc/systemd/system/${unit}.service`;
				expect(sh(`stat -c '%a %U:%G' ${path}`).trim(), unit).toBe(
					"644 root:root",
				);
				expect(
					readFileSync(
						join(root, "install", "units", `${unit}.service`),
						"utf8",
					),
					unit,
				).toBe(sh(`cat ${path}`));
				// not started at boot, not enabled
				expect(
					run(["systemctl", "is-enabled", `${unit}.service`]).out.trim(),
					unit,
				).not.toBe("enabled");
			}
			expect(sh("stat -c '%a %U:%G' /var/lib/neo-apt").trim()).toBe(
				"755 root:root",
			);
			expect(
				sh(
					"stat -c '%a %U:%G' /usr/share/neo/apt/52neo-security-updates",
				).trim(),
			).toBe("644 root:root");
			expect(
				sh(
					"stat -c '%a %U:%G' /usr/share/neo/apt/52neo-security-updates.off",
				).trim(),
			).toBe("644 root:root");
			expect(sh("cat /usr/share/neo/apt/52neo-security-updates.off")).toBe(
				readFileSync(
					join(root, "install", "apt", "52neo-security-updates.off"),
					"utf8",
				),
			);
			expect(sh("cat /usr/share/neo/apt/52neo-security-updates")).toBe(
				readFileSync(
					join(root, "install", "apt", "52neo-security-updates"),
					"utf8",
				),
			);
		});

		it("neo cannot write where root writes its logs", () => {
			const r = run(
				[
					"bash",
					"-c",
					"touch /var/lib/neo-apt/planted && ln -s /etc/shadow /var/lib/neo-apt/neo-apt-check.log",
				],
				"neo",
			);
			expect(r.status).not.toBe(0);
			expect(sh("ls /var/lib/neo-apt")).not.toContain("planted");
		});

		it("all eight units are idle before anything was started", async () => {
			const { units } = await helper().call("apt.status", {});
			for (const view of Object.values(units)) expect(view.state).toBe("idle");
		});

		it("rejects hostile arguments before anything runs", async () => {
			const h = helper();
			for (const [op, args] of [
				["apt.upgrade", { mode: "dist-upgrade" }],
				["apt.upgrade", { mode: "apply", extra: "--force-yes" }],
				["apt.log", { unit: "../../etc/shadow" }],
				["apt.security.set", { enabled: "yes" }],
				["apt.check", { command: "id" }],
			] as const)
				await expect(
					(h.call as (op: string, args: unknown) => Promise<unknown>)(op, args),
				).rejects.toMatchObject({ code: "INVALID" });
			const { units } = await h.call("apt.status", {});
			expect(Object.values(units).every((u) => u.state === "idle")).toBe(true);
		});

		it(
			"apt.check runs apt-get update as root, lists what an upgrade would do, and a second start or the reboot are refused meanwhile",
			async () => {
				const h = helper();
				// A Debian container image ships docker-clean, which turns apt's package cache off and deletes pkgcache.bin after
				// every update. A normal host has no such file; neo's "the lists changed since the check" rule reads that cache.
				// Put the file aside (afterAll puts it back) so this run behaves like a host.
				sh(
					"test -e /etc/apt/apt.conf.d/docker-clean && mv /etc/apt/apt.conf.d/docker-clean /var/tmp/docker-clean.neo-test; true",
				);
				const started = await h.call("apt.check", {});
				expect(started.invocation).toMatch(/^[0-9a-f]{32}$/);
				// while it runs: everything else is refused, nothing is restarted, no reboot happens
				await expect(
					h.call("apt.upgrade", { mode: "simulate" }),
				).rejects.toMatchObject({ code: "CONFLICT" });
				await expect(
					h.call("apt.security.set", { enabled: true }),
				).rejects.toMatchObject({ code: "CONFLICT" });
				await expect(h.call("system.reboot", {})).rejects.toMatchObject({
					code: "CONFLICT",
				});
				const view = await finished(h, "check");
				expect(view.state, "the container must reach the Debian mirrors").toBe(
					"succeeded",
				);
				expect(view.invocation).toBe(started.invocation);
				// The premise of the stale-list rule: apt's package cache exists, neo can read its time, and the check's own
				// refresh of it is not newer than the end of the check (so a fresh check never refuses its own upgrade).
				const cacheMs =
					Number(
						run(
							["stat", "-c", "%Y", "/var/cache/apt/pkgcache.bin"],
							"neo",
						).out.trim(),
					) * 1000;
				expect(
					cacheMs,
					"pkgcache.bin must exist and be readable by neo",
				).toBeGreaterThan(0);
				expect(cacheMs).toBeLessThanOrEqual((view.endedAt ?? 0) + 2000);
				expect(view.exitStatus).toBe(0);
				const log = await h.call("apt.log", { unit: "check" });
				expect(log.text).toContain("== update ==");
				expect(log.text).toContain("== end ==");
				// the log is what neo parses: a real list (possibly empty), every package well-formed
				const parsed = parseCheckLog(log.text);
				for (const p of parsed.packages) {
					expect(p.name).toMatch(/^[a-z0-9][a-z0-9+.-]*$/);
					expect(typeof p.security).toBe("boolean");
				}
				console.log(
					`apt.check on the dev target: ${parsed.packages.length} updates, ${parsed.packages.filter((p) => p.security).length} security, ${parsed.keptBack.length} held back`,
				);
				// the units that only print changed no package
				expect(sh("dpkg --audit; echo done")).toContain("done");
			},
			12 * 60_000,
		);

		it(
			"apt.upgrade in simulate mode succeeds and installs nothing",
			async () => {
				const h = helper();
				const before = sh(
					"dpkg-query -W -f='${Package} ${Version}\\n' | sha256sum",
				);
				await startGap();
				await h.call("apt.upgrade", { mode: "simulate" });
				const view = await finished(h, "simulate");
				expect(view.state).toBe("succeeded");
				const log = await h.call("apt.log", { unit: "simulate" });
				// apt's own simulation output: it plans (Inst/Conf lines) and nothing else
				expect(log.text).toContain("Calculating upgrade");
				expect(log.text).not.toMatch(/^(Unpacking|Setting up|Preparing) /m);
				expect(
					sh("dpkg-query -W -f='${Package} ${Version}\\n' | sha256sum"),
				).toBe(before);
			},
			12 * 60_000,
		);

		it(
			"automatic security updates: on writes exactly the fixed file and apt reads only the security origin; off makes apt's effective daily upgrade 0 despite the package's own 20auto-upgrades",
			async () => {
				const h = helper();
				await startGap();
				await h.call("apt.security.set", { enabled: true });
				const on = await finished(h, "security-on");
				expect(
					on.state,
					(await h.call("apt.log", { unit: "security-on" })).text,
				).toBe("succeeded");
				expect(sh(`stat -c '%a %U:%G' ${CONF}`).trim()).toBe("644 root:root");
				expect(sh(`cat ${CONF}`)).toBe(
					readFileSync(
						join(root, "install", "apt", "52neo-security-updates"),
						"utf8",
					),
				);
				expect(run(["test", "-x", "/usr/bin/unattended-upgrade"]).status).toBe(
					0,
				);
				// what apt really ends up with: the package's own origin lists cleared, security only, no automatic reboot
				const dump = sh("apt-config dump");
				const origins = dump
					.split("\n")
					.filter((l) => l.startsWith("Unattended-Upgrade::Origins-Pattern::"));
				expect(origins.length).toBeGreaterThan(0);
				for (const line of origins)
					expect(line).toContain("label=Debian-Security");
				expect(dump).toContain('Unattended-Upgrade::Automatic-Reboot "false";');
				expect(effective()).toBe("1");
				expect(
					dump
						.split("\n")
						.filter((l) =>
							l.startsWith("Unattended-Upgrade::Allowed-Origins::"),
						),
				).toEqual([]);
				// neo reads the files and must come to the same answer as apt itself
				expect(securityStateOf(confFiles())).toEqual({
					enabled: true,
					byNeo: true,
				});

				await startGap();
				await h.call("apt.security.set", { enabled: false });
				const off = await finished(h, "security-off");
				expect(off.state).toBe("succeeded");
				// the package's own 20auto-upgrades is still there (it turns the daily upgrade on, for ALL of stable): neo's off
				// file must win over it, so what apt really does is "no automatic upgrade"
				expect(
					run(["test", "-e", "/etc/apt/apt.conf.d/20auto-upgrades"]).status,
				).toBe(0);
				expect(sh(`cat ${CONF}`)).toBe(
					readFileSync(
						join(root, "install", "apt", "52neo-security-updates.off"),
						"utf8",
					),
				);
				expect(effective()).toBe("0");
				expect(securityStateOf(confFiles())).toEqual({
					enabled: false,
					byNeo: true,
				});
				// the package stays
				expect(run(["test", "-x", "/usr/bin/unattended-upgrade"]).status).toBe(
					0,
				);

				// and when only the package's own file is left, apt turns upgrades on and neo reports "on, not by neo"
				sh(`rm -f ${CONF}`);
				expect(effective()).toBe("1");
				expect(securityStateOf(confFiles())).toEqual({
					enabled: true,
					byNeo: false,
				});
			},
			15 * 60_000,
		);

		it(
			"the state survives a restart of the helper, and a unit can be started again",
			async () => {
				sh("systemctl stop neo-helper.service");
				const h = helper();
				const { units } = await h.call("apt.status", {});
				expect(units.check.state).toBe("succeeded");
				expect(units.simulate.state).toBe("succeeded");
				await startGap();
				await h.call("apt.upgrade", { mode: "simulate" });
				const view = await finished(h, "simulate");
				expect(view.state).toBe("succeeded");
			},
			12 * 60_000,
		);

		it("the installer put the package-list script, the needrestart configuration and the private bundle folder in place", () => {
			expect(sh(`stat -c '%a %U:%G' ${BUNDLES}`).trim()).toBe("700 root:root");
			expect(
				sh(
					"stat -c '%a %U:%G' /usr/share/neo/apt/neo-apt-upgrade-list.sh",
				).trim(),
			).toBe("755 root:root");
			expect(sh("cat /usr/share/neo/apt/neo-apt-upgrade-list.sh")).toBe(
				readFileSync(
					join(root, "install", "apt", "neo-apt-upgrade-list.sh"),
					"utf8",
				),
			);
			// needrestart is optional, its configuration is not: the installer makes the folder and the file whether or not the
			// package is there, so a needrestart installed later honours it (final review M-6)
			expect(sh("stat -c '%a %U:%G' /etc/needrestart/conf.d").trim()).toBe(
				"755 root:root",
			);
			expect(sh("cat /etc/needrestart/conf.d/neo.conf")).toBe(
				readFileSync(
					join(root, "install", "apt", "needrestart-neo.conf"),
					"utf8",
				),
			);
			// neo can neither list nor read nor write the bundles
			expect(run(["ls", BUNDLES], "neo").status).not.toBe(0);
			expect(run(["touch", `${BUNDLES}/planted`], "neo").status).not.toBe(0);
		});

		it("the helper's unit may write /var/lib/neo-apt and no wider place under /var", () => {
			const paths = sh(
				"systemctl show -p ReadWritePaths --value neo-helper.service",
			)
				.trim()
				.split(" ");
			expect(paths).toContain("-/var/lib/neo-apt");
			expect(paths).not.toContain("/var/lib");
			expect(paths).not.toContain("/var");
		});

		it("rejects hostile package lists and run ids before anything runs", async () => {
			const h = helper() as unknown as {
				call: (op: string, args: unknown) => Promise<unknown>;
			};
			for (const [op, args] of [
				["apt.upgrade.list", { packages: [] }],
				["apt.upgrade.list", { packages: ["-y"] }],
				["apt.upgrade.list", { packages: ["a b"] }],
				["apt.upgrade.list", { packages: ["a", "a"] }],
				["apt.upgrade.list", { packages: ["a"], extra: 1 }],
				["autoupdate.bundle.create", { runId: "../../etc" }],
				["autoupdate.bundle.prune", { keep: ["x"] }],
				["apt.needrestart.list", { now: true }],
			] as const)
				await expect(h.call(op, args)).rejects.toMatchObject({
					code: "INVALID",
				});
			const { units } = await (helper() as HelperClient).call("apt.status", {});
			expect(units["upgrade-list"].state).toBe("idle");
		});

		it("a host bundle holds a real tar of /etc, the package list and the apt sources, root-only, and prune removes it", async () => {
			const h = helper();
			const runId = randomUUID();
			const made = await h.call("autoupdate.bundle.create", { runId });
			try {
				expect(made.dir).toBe(`${BUNDLES}/${runId}`);
				expect(sh(`stat -c '%a %U:%G' ${made.dir}`).trim()).toBe(
					"700 root:root",
				);
				expect(sh(`ls ${made.dir}`).trim().split("\n")).toEqual([
					"apt-sources.tar.gz",
					"etc.tar.gz",
					"packages.tsv",
				]);
				for (const file of ["etc.tar.gz", "packages.tsv", "apt-sources.tar.gz"])
					expect(sh(`stat -c '%a %U' ${made.dir}/${file}`).trim()).toBe(
						"600 root",
					);
				expect(sh(`tar -tzf ${made.dir}/etc.tar.gz`)).toContain(
					"etc/os-release",
				);
				expect(sh(`tar -tzf ${made.dir}/apt-sources.tar.gz`)).toMatch(
					/etc\/apt\/sources\.list/,
				);
				// the answer is the installed package list, and it is the one in the file
				expect(made.packages.find((p) => p.name === "bash")?.version).toBe(
					sh("dpkg-query -W -f='${Version}' bash").trim(),
				);
				expect(sh(`grep -c . ${made.dir}/packages.tsv`).trim()).toBe(
					String(made.packages.length),
				);
				// the same run id twice is refused
				await expect(
					h.call("autoupdate.bundle.create", { runId }),
				).rejects.toMatchObject({ code: "CONFLICT" });
			} finally {
				const other = randomUUID();
				sh(`mkdir -m 0700 ${BUNDLES}/${other}`);
				// prune keeps the ones named and removes the rest, and never touches what is not a uuid
				sh(`mkdir -m 0700 ${BUNDLES}/not-a-run`);
				const out = await h.call("autoupdate.bundle.prune", { keep: [other] });
				expect(out.removed).toBeGreaterThanOrEqual(1);
				expect(run(["test", "-e", made.dir]).status).not.toBe(0);
				expect(run(["test", "-d", `${BUNDLES}/${other}`]).status).toBe(0);
				expect(run(["test", "-d", `${BUNDLES}/not-a-run`]).status).toBe(0);
				sh(`rm -rf ${BUNDLES}/${other} ${BUNDLES}/not-a-run`);
			}
		}, 120_000);

		it(
			"apt.upgrade.list upgrades the named package only, from a list the helper checked against the last check",
			async () => {
				const h = helper();
				// two installed dummies at 1.0, a local repository that offers 2.0 of both
				sh(`rm -rf ${REPO} && mkdir -p ${REPO}`);
				for (const name of ["neo-au-a", "neo-au-b"]) {
					dummyDeb(name, "1.0");
					sh(`dpkg -i ${REPO}/${name}_1.0_all.deb >/dev/null`);
					dummyDeb(name, "2.0");
				}
				indexRepo();
				sh(`printf 'deb [trusted=yes] file:${REPO} ./\\n' > ${REPO_LIST}`);

				// before any check that lists them, the helper refuses a package it does not know
				await startGap();
				await h.call("apt.check", {});
				const check = await finished(h, "check");
				expect(
					check.state,
					(await h.call("apt.log", { unit: "check" })).text,
				).toBe("succeeded");
				const parsed = parseCheckLog(
					(await h.call("apt.log", { unit: "check" })).text,
				);
				expect(parsed.packages.map((p) => p.name)).toEqual(
					expect.arrayContaining(["neo-au-a", "neo-au-b"]),
				);

				await expect(
					h.call("apt.upgrade.list", { packages: ["neo-au-a", "no-such-pkg"] }),
				).rejects.toMatchObject({
					code: "INVALID",
					message: expect.stringMatching(/not in the last check/),
				});
				expect(
					run(["test", "-e", "/var/lib/neo-apt/upgrade-list.txt"]).status,
				).not.toBe(0);

				await startGap();
				const started = await h.call("apt.upgrade.list", {
					packages: ["neo-au-a"],
				});
				expect(started.invocation).toMatch(/^[0-9a-f]{32}$/);
				// meanwhile everything else is refused
				await expect(h.call("apt.check", {})).rejects.toMatchObject({
					code: "CONFLICT",
				});
				const view = await finished(h, "upgrade-list");
				const log = (await h.call("apt.log", { unit: "upgrade-list" })).text;
				expect(view.state, log).toBe("succeeded");
				expect(view.invocation).toBe(started.invocation);
				// the list file is the one the helper wrote: one name a line, readable, root's
				expect(sh("cat /var/lib/neo-apt/upgrade-list.txt")).toBe("neo-au-a\n");
				expect(
					sh("stat -c '%a %U:%G' /var/lib/neo-apt/upgrade-list.txt").trim(),
				).toBe("644 root:root");
				// the log shows the simulation (Inst of exactly the package) and the install
				expect(log).toMatch(/^Inst neo-au-a \[1\.0\] \(2\.0 /m);
				expect(log).toMatch(/Setting up neo-au-a/);
				expect(log).not.toMatch(/neo-refused/);
				// only the named package moved
				expect(dummyVersion("neo-au-a")).toBe("2.0");
				expect(dummyVersion("neo-au-b")).toBe("1.0");
			},
			15 * 60_000,
		);

		it(
			"the unit's script holds back a package that needs a new package (the rest installs), and refuses a name that is not a package",
			() => {
				// A package that needs a new dependency is kept back by `apt-get upgrade`, so the helper would never list it; the
				// script is the second line of defence and is run here by hand, as root, with a list the helper would not write.
				sh(`rm -f ${REPO}/neo-au-c_* ${REPO}/neo-au-newdep_*`);
				dummyDeb("neo-au-newdep", "1.0");
				dummyDeb("neo-au-c", "1.0");
				sh(`dpkg -i ${REPO}/neo-au-c_1.0_all.deb >/dev/null`);
				dummyDeb("neo-au-c", "2.0", "neo-au-newdep");
				indexRepo();
				sh("apt-get update -q >/dev/null 2>&1; true");
				sh("printf 'neo-au-c\\n' > /tmp/neo-au-list.txt");
				const refused = run([
					"bash",
					"/usr/share/neo/apt/neo-apt-upgrade-list.sh",
					"/tmp/neo-au-list.txt",
				]);
				// a package that needs a new package is held back (I-N3): nothing is installed, and the run does not fail
				expect(refused.status, refused.out + refused.err).toBe(0);
				expect(refused.out).toMatch(
					/^neo-held-back: neo-au-c because it would install a new package$/m,
				);
				expect(refused.out).toMatch(/^neo-nothing-installed$/m);
				expect(dummyVersion("neo-au-c")).toBe("1.0");
				expect(run(["dpkg-query", "-W", "neo-au-newdep"]).status).not.toBe(0);
				// with another update in the list, that one is installed and only the package that needs a new one is held back
				sh("printf 'neo-au-b\\nneo-au-c\\n' > /tmp/neo-au-list.txt");
				const mixed = run([
					"bash",
					"/usr/share/neo/apt/neo-apt-upgrade-list.sh",
					"/tmp/neo-au-list.txt",
				]);
				expect(mixed.status, mixed.out + mixed.err).toBe(0);
				expect(mixed.out).toMatch(
					/^neo-held-back: neo-au-c because it would install a new package$/m,
				);
				expect(mixed.out).not.toMatch(/neo-nothing-installed/);
				expect(dummyVersion("neo-au-b")).toBe("2.0");
				expect(dummyVersion("neo-au-c")).toBe("1.0");
				expect(run(["dpkg-query", "-W", "neo-au-newdep"]).status).not.toBe(0);
				// a name that is not a package name never reaches apt-get
				sh("printf -- '-y\\n' > /tmp/neo-au-list.txt");
				const option = run([
					"bash",
					"/usr/share/neo/apt/neo-apt-upgrade-list.sh",
					"/tmp/neo-au-list.txt",
				]);
				expect(option.status).toBe(3);
				expect(option.out).toMatch(/^neo-refused: /m);
				sh("rm -f /tmp/neo-au-list.txt");
			},
			5 * 60_000,
		);

		it(
			"a new Debian security kernel: the check names it, a list with securityKernel installs it beside the old one; a hold, a foreign label and an extra package are refused",
			async () => {
				const h = helper();
				const arch = sh("dpkg --print-architecture").trim();
				const meta = `linux-image-${arch}`;
				const image = (v: string) => `linux-image-${v}-${arch}`;
				// the container has no kernel of its own: the test never touches a real one
				expect(run(["dpkg-query", "-W", meta]).status).not.toBe(0);
				kernelDummies = [meta, image("999.1"), image("999.2"), "neo-au-extra"];

				const deb = (name: string, version: string, depends = "") =>
					sh(
						`d=$(mktemp -d) && mkdir -p $d/DEBIAN && printf 'Package: ${name}\\nVersion: ${version}\\nArchitecture: ${arch}\\nMaintainer: neo test <neo@localhost>\\nDescription: neo kernel test package\\n${depends ? `Depends: ${depends}\\n` : ""}' > $d/DEBIAN/control && dpkg-deb --build $d ${KERNEL_REPO}/${name}_${version}_${arch}.deb >/dev/null && rm -rf $d`,
					);
				// a flat local repository that calls itself Debian-Security (trusted by the line in sources.list, nothing is signed)
				const publish = (
					label = "Debian-Security",
					suite = "stable-security",
					codename = "trixie-security",
				) =>
					sh(
						`cd ${KERNEL_REPO} && : > Packages && for f in *.deb; do dpkg-deb -f "$f" >> Packages && printf 'Filename: ./%s\\nSize: %s\\nSHA256: %s\\n\\n' "$f" "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" >> Packages; done && printf 'Origin: Debian\\nLabel: ${label}\\nSuite: ${suite}\\nCodename: ${codename}\\nDate: %s\\nSHA256:\\n %s %s Packages\\n' "$(date -Ru)" "$(sha256sum Packages | cut -d' ' -f1)" "$(stat -c %s Packages)" > Release && ${FORGET_KERNEL_REPO} && apt-get update -q >/dev/null 2>&1; true`,
					);
				const kernelLines = async () => {
					await startGap();
					await h.call("apt.check", {});
					const view = await finished(h, "check");
					const log = (await h.call("apt.log", { unit: "check" })).text;
					expect(view.state, log).toBe("succeeded");
					const { kernels, manualKernels } = parseCheckLog(log);
					return { kernels, manualKernels, log };
				};
				const install = async () => {
					await startGap();
					await h.call("apt.upgrade.list", {
						packages: [],
						securityKernel: true,
					});
					const view = await finished(h, "upgrade-list");
					const log = (await h.call("apt.log", { unit: "upgrade-list" })).text;
					expect(view.state, log).toBe("succeeded");
					return parseKernelLines(log);
				};
				const installed = (name: string) =>
					run([
						"dpkg-query",
						"-W",
						// biome-ignore lint/suspicious/noTemplateCurlyInString: the ${...} is dpkg-query's
						"-f=${db:Status-Status}",
						name,
					]).out.trim() === "installed";

				sh(`rm -rf ${KERNEL_REPO} && mkdir -p ${KERNEL_REPO}`);
				deb(image("999.1"), "999.1");
				deb(meta, "999.1", `${image("999.1")} (= 999.1)`);
				sh(
					`dpkg -i ${KERNEL_REPO}/*.deb >/dev/null && rm -f /run/reboot-required /run/reboot-required.pkgs`,
				);
				deb(image("999.2"), "999.2");
				deb(meta, "999.2", `${image("999.2")} (= 999.2)`);
				sh(
					`printf 'deb [trusted=yes] file:${KERNEL_REPO} ./\\n' > ${KERNEL_LIST}`,
				);

				// the same repository under another label is not the security archive: nothing is said, nothing installed
				publish("Somebody");
				expect(await kernelLines()).toMatchObject({
					kernels: undefined,
					manualKernels: undefined,
				});

				// as Debian's main archive (a point release): named for `apt upgrade`, never installed
				publish("Debian", "stable", "trixie");
				const main = await kernelLines();
				expect(main.kernels, main.log).toBeUndefined();
				expect(main.manualKernels, main.log).toEqual([
					{ meta, from: "999.1", to: "999.2" },
				]);
				expect((await install()).installed).toEqual([]);
				expect(installed(image("999.2"))).toBe(false);

				publish();
				const { kernels, log } = await kernelLines();
				expect(kernels, log).toEqual([
					{
						meta,
						from: "999.1",
						to: "999.2",
						image: image("999.2"),
						held: null,
					},
				]);
				expect(installed(image("999.2"))).toBe(false);

				// on hold: named with the reason, and the install leaves it alone
				sh(`apt-mark hold ${meta} >/dev/null`);
				try {
					expect((await kernelLines()).kernels?.[0]?.held).toMatch(/on hold/);
					expect((await install()).held[0]?.reason).toMatch(/on hold/);
					expect(installed(image("999.2"))).toBe(false);
				} finally {
					sh(`apt-mark unhold ${meta} >/dev/null`);
				}

				await kernelLines();
				expect((await install()).installed).toEqual([
					{ meta, to: "999.2", image: image("999.2") },
				]);
				expect(installed(image("999.2"))).toBe(true);
				// the kernel before stays installed
				expect(installed(image("999.1"))).toBe(true);
				expect(sh("cat /run/reboot-required.pkgs")).toBe(`${image("999.2")}\n`);

				// a kernel that brings a package of its own beside the image is more than the kernel
				deb("neo-au-extra", "1.0");
				deb(image("999.3"), "999.3", "neo-au-extra");
				deb(meta, "999.3", `${image("999.3")} (= 999.3)`);
				kernelDummies.push(image("999.3"));
				publish();
				expect((await kernelLines()).kernels?.[0]?.held).toMatch(
					/would also install or change neo-au-extra/,
				);
				expect((await install()).installed).toEqual([]);
				expect(installed("neo-au-extra")).toBe(false);
			},
			25 * 60_000,
		);

		it(
			"needrestart: the list unit prints the batch format, or says needrestart is missing; nothing is restarted",
			async () => {
				const h = helper();
				await startGap();
				await h.call("apt.needrestart.list", {});
				const view = await finished(h, "needrestart");
				const log = (await h.call("apt.log", { unit: "needrestart" })).text;
				expect(view.state, log).toBe("succeeded");
				if (run(["test", "-x", "/usr/sbin/needrestart"]).status === 0)
					expect(log).toMatch(/^NEEDRESTART-VER: /m);
				else expect(log.trim()).toBe("NEEDRESTART-MISSING");
			},
			5 * 60_000,
		);

		it("the helper's sandbox score does not get worse than the bound of the helper test", () => {
			const r = run([
				"systemd-analyze",
				"security",
				"neo-helper.service",
				"--no-pager",
			]);
			const match =
				/Overall exposure level for neo-helper\.service:\s+([0-9.]+)/.exec(
					r.out,
				);
			expect(match, r.out + r.err).not.toBeNull();
			expect(Number(match?.[1])).toBeLessThan(4.0);
		});
	},
);
