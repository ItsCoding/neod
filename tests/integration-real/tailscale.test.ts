import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileResult } from "../../packages/host/src/exec.js";
import type { HostExec } from "../../packages/host/src/ports.js";
import { createRealTailscale } from "../../packages/host/src/real/tailscale.js";
import {
	container,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Stage 62 (install/stages/62-tailscale.sh) against the dev target, without the rest of the installer: the stage is
// sourced the way install.sh does it. The real tailscaled runs logged out; the fake CLI stands in for a logged-in node.
const remote = `/var/tmp/neo-ts-test-${process.pid}`;
const INSTALL = `${remote}/a/neo/install`;
const KEYRING = "/usr/share/keyrings/tailscale-archive-keyring.gpg";
const LIST = "/etc/apt/sources.list.d/tailscale.list";
const FAKES = fileURLToPath(new URL("../fakes", import.meta.url));

/** Runs the stage the way install.sh sources it. `install` is the directory holding lib.sh and stages/. */
const stage = (opts: {
	install?: string;
	noTailscale?: boolean;
	path?: string;
}) =>
	run([
		"bash",
		"-c",
		`set -euo pipefail; ${opts.path ? `export PATH=${opts.path}:$PATH; ` : ""}HERE=${opts.install ?? INSTALL}; NO_TAILSCALE=${opts.noTailscale ? 1 : 0}; . $HERE/lib.sh; . $HERE/stages/62-tailscale.sh`,
	]);

/** `tailscale` commands as the login user: reading the status needs no privilege. */
const asUser: HostExec = (bin, args, opts) =>
	execFileResult(
		"docker",
		["exec", "-i", "-u", "user", container, bin, ...args],
		opts,
	);

const removeTailscale = () =>
	sh(
		"systemctl disable --now tailscaled 2>/dev/null || true; DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq tailscale >/dev/null 2>&1 || true; rm -f /usr/share/keyrings/tailscale-archive-keyring.gpg /etc/apt/sources.list.d/tailscale.list /etc/sysctl.d/60-neo.conf; true",
	);

describe.skipIf(skipRealHost)("tailscale stage and status reader", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-ts-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeTailscale();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", ["cp", FAKES, `${container}:${remote}/fakes`]);
	}, 10 * 60_000);

	afterAll(() => {
		removeTailscale();
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 300_000);

	it("--no-tailscale installs nothing", () => {
		const r = stage({ noTailscale: true });
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out).toContain("tailscale: skipped (--no-tailscale)");
		expect(run(["sh", "-c", "command -v tailscale"]).status).not.toBe(0);
		expect(run(["test", "-e", LIST]).status).not.toBe(0);
		expect(run(["test", "-e", KEYRING]).status).not.toBe(0);
		expect(run(["test", "-e", "/etc/sysctl.d/60-neo.conf"]).status).not.toBe(0);
	});

	it("a changed keyring hash aborts before apt runs and leaves no key or source behind", () => {
		// A copy of the install tree whose pinned hash is wrong, and an apt-get that records any call.
		sh(
			`rm -rf ${remote}/bad && cp -r ${INSTALL} ${remote}/bad && sed -i 's/^3e03dacf/00000000/' ${remote}/bad/tailscale/tailscale-archive-keyring.gpg.sha256 && mkdir -p ${remote}/shim && printf '#!/bin/sh\\necho "$@" >> ${remote}/apt-calls\\nexit 1\\n' > ${remote}/shim/apt-get && chmod +x ${remote}/shim/apt-get && rm -f ${remote}/apt-calls`,
		);
		const r = stage({ install: `${remote}/bad`, path: `${remote}/shim` });
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("does not match its pinned SHA-256");
		expect(run(["test", "-e", `${remote}/apt-calls`]).status).not.toBe(0);
		expect(run(["test", "-e", KEYRING]).status).not.toBe(0);
		expect(run(["test", "-e", LIST]).status).not.toBe(0);
	});

	it(
		"the stage installs tailscale from the pinned source and starts tailscaled",
		() => {
			const r = stage({});
			expect(r.status, r.err + r.out).toBe(0);
			expect(run(["sh", "-c", "command -v tailscale"]).status).toBe(0);
			// The key is the pinned one and the source names it with signed-by, for this repository only.
			const want = sh(
				"awk '$2 == \"tailscale-archive-keyring.gpg\" { print $1 }' " +
					`${INSTALL}/tailscale/tailscale-archive-keyring.gpg.sha256`,
			).trim();
			expect(sh(`sha256sum ${KEYRING}`).split(" ")[0]).toBe(want);
			expect(sh(`cat ${LIST}`).trim()).toBe(
				`deb [signed-by=${KEYRING}] https://pkgs.tailscale.com/stable/debian trixie main`,
			);
			expect(ok(["systemctl", "is-active", "tailscaled"]).trim()).toBe(
				"active",
			);
			expect(ok(["systemctl", "is-enabled", "tailscaled"]).trim()).toBe(
				"enabled",
			);
			// A logged-out daemon: the installer says what to do and does not do it.
			expect(r.out).toContain("Log in to Tailscale: sudo tailscale up");
		},
		15 * 60_000,
	);

	it("ip_nonlocal_bind is 1, now and in /etc/sysctl.d/60-neo.conf", () => {
		expect(ok(["sysctl", "-n", "net.ipv4.ip_nonlocal_bind"]).trim()).toBe("1");
		expect(ok(["sysctl", "-n", "net.ipv6.ip_nonlocal_bind"]).trim()).toBe("1");
		const conf = sh("cat /etc/sysctl.d/60-neo.conf");
		expect(conf).toContain("net.ipv4.ip_nonlocal_bind = 1");
		expect(conf).toContain("net.ipv6.ip_nonlocal_bind = 1");
		expect(sh("stat -c '%a %U' /etc/sysctl.d/60-neo.conf").trim()).toBe(
			"644 root",
		);
	});

	it("a second run changes nothing", () => {
		const snapshot = () =>
			sh(
				`dpkg-query -W -f='\${Version}\\n' tailscale; sha256sum ${KEYRING} ${LIST} /etc/sysctl.d/60-neo.conf; systemctl show tailscaled -p MainPID -p ActiveEnterTimestampMonotonic`,
			);
		const before = snapshot();
		const r = stage({});
		expect(r.status, r.err + r.out).toBe(0);
		expect(r.out).toContain("tailscale: already installed, left as it is");
		expect(r.out).toContain("tailscale: no change");
		expect(snapshot()).toBe(before);
	});

	it("status of a fresh daemon is needs-login or stopped with no ipv4", async () => {
		// Give the daemon a moment to reach its state after the unit started.
		let status = await createRealTailscale({ exec: asUser }).status();
		for (let i = 0; i < 30 && status.backend === "no-state"; i++) {
			await new Promise((done) => setTimeout(done, 1000));
			status = await createRealTailscale({ exec: asUser }).status();
		}
		expect(status.installed).toBe(true);
		expect(["needs-login", "stopped"]).toContain(status.backend);
		expect(status.ipv4).toBeNull();
		expect(status.ipv6).toBeNull();
		if (status.backend === "needs-login" && status.authUrl)
			expect(status.authUrl.startsWith("https://")).toBe(true);
		expect(status.version).toMatch(/^1\./);
	}, 60_000);

	it("the installer did not log in, set an operator or change a setting", () => {
		// `tailscale debug prefs` is read-only; a fresh daemon has no operator and is not logged in.
		const prefs = sh("tailscale debug prefs 2>/dev/null || true");
		expect(prefs).not.toMatch(/"OperatorUser":\s*"[^"]+"/);
		expect(prefs).not.toMatch(/"LoggedOut":\s*false/);
	});

	it("NEO_TAILSCALE_BIN=fake-tailscale.sh reports running 100.64.0.7", async () => {
		const fake = `${remote}/fakes/fake-tailscale.sh`;
		const status = await createRealTailscale({
			bin: fake,
			exec: asUser,
		}).status();
		expect(status).toMatchObject({
			installed: true,
			backend: "running",
			ipv4: "100.64.0.7",
			ipv6: "fd7a:115c:a1e0::7",
			dnsName: "neo.example-tailnet.ts.net",
			tailnet: "example-tailnet.ts.net",
		});
	});
});
