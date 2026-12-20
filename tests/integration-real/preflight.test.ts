import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	installIn,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

const remote = `/var/tmp/neo-preflight-test-${process.pid}`;
// Paths an install creates. After a refusal none of them may exist.
const INSTALLED_PATHS =
	"/opt/neo /etc/neo /var/lib/neo /etc/systemd/system/neo.service /usr/local/bin/neo /usr/share/neo";

const nothingInstalled = () =>
	expect(sh(`ls -d ${INSTALLED_PATHS} 2>/dev/null; true`)).toBe("");

describe.skipIf(skipRealHost)("installer preflight refusals", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-preflight-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		sh(`mkdir -p ${remote}/a`);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
	}, 60 * 60_000);

	afterAll(() => {
		rmSync(work, { recursive: true, force: true });
		run(["rm", "-rf", remote]);
	});

	it("refuses a Debian release other than 13 and installs nothing", () => {
		writeFileSync(join(work, "os-release"), 'ID=debian\nVERSION_ID="12"\n');
		execFileSync("docker", [
			"cp",
			join(work, "os-release"),
			`${container}:${remote}/os-release`,
		]);
		const r = installIn(
			`${remote}/a`,
			`mount --bind ${remote}/os-release /etc/os-release`,
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(/Debian 13/);
		expect(r.err).toMatch(/debian 12/);
		nothingInstalled();
		// The bind mount lived in the installer's own mount namespace only.
		expect(sh("grep VERSION_ID= /etc/os-release")).toMatch(/"13"/);
	}, 300_000);

	it("refuses a release built for another CPU architecture and installs nothing", () => {
		sh(
			`cp -a ${remote}/a ${remote}/x64 && mv ${remote}/x64/neo/node/node-v26.15.0-linux-arm64.tar.xz ${remote}/x64/neo/node/node-v26.15.0-linux-x64.tar.xz`,
		);
		const r = install(`${remote}/x64`);
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(/another CPU architecture/);
		nothingInstalled();
		run(["rm", "-rf", `${remote}/x64`]);
	}, 300_000);

	it("refuses when /opt has less than 2 GiB free and installs nothing", () => {
		const r = installIn(
			`${remote}/a`,
			"mkdir -p /opt && mount -t tmpfs -o size=64m tmpfs /opt",
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(/less than 2 GiB free on \/opt/);
		nothingInstalled();
	}, 300_000);

	it("refuses when a login account called neo exists, says how to rename it, and installs nothing", () => {
		sh("useradd --create-home --shell /bin/bash neo");
		try {
			const r = install(`${remote}/a`);
			expect(r.status).not.toBe(0);
			expect(r.err).toMatch(/an account named neo already exists/);
			expect(r.err).toMatch(/usermod -l NEWNAME -d \/home\/NEWNAME -m neo/);
			expect(r.err).toMatch(/groupmod -n NEWNAME neo/);
			nothingInstalled();
			// The account is as it was: still a login shell, nobody made it the service user.
			expect(sh("getent passwd neo")).toMatch(/:\/home\/neo:\/bin\/bash/);
		} finally {
			sh("userdel --remove neo; getent group neo && groupdel neo; true");
		}
	}, 300_000);

	it("refuses to run as a non-root user and installs nothing", () => {
		const r = run(
			["bash", `${remote}/a/neo/install/install.sh`, "--yes"],
			"user",
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(/run as root/);
		nothingInstalled();
	});
});
