import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { NeoRunStatusFile } from "../../packages/shared/src/neo-update.js";

// install/update/{lib,run,rollback}.sh: the commands of the transient unit `neo-update` that neo-helper starts. They run here
// against a temporary tree (the NEO_UPDATE_* variables move every path) with fake systemctl, curl, sleep, install and mv, so
// what is checked is what they decide: which flags the installer gets, what status.json says at each point, that a failed
// installer brings neo back, and that a rollback changes nothing when its checks fail.
const dirOfScripts = join(import.meta.dirname, "..", "..", "install", "update");
const RUN = "0123456789abcdef";
const OLD = "0.0.0-old0001";
const NEW = "0.0.0-new0002";
const uid = String(process.getuid?.() ?? 0);

let dir = "";
const p = (name: string) => join(dir, name);

function fakeBin() {
	const bin = p("bin");
	mkdirSync(bin);
	const script = (name: string, body: string) => {
		writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	};
	// records every call; `is-active` answers from the file `neo-active` (absent: inactive)
	script(
		"systemctl",
		`echo "systemctl $*" >> '${p("calls")}'\nif [ "$1" = is-active ]; then [ -e '${p("neo-active")}' ]; exit $?; fi\nif [ "$1" = start ]; then : > '${p("neo-active")}'; fi\nif [ "$1" = stop ]; then rm -f '${p("neo-active")}'; fi\nexit 0`,
	);
	script(
		"curl",
		`echo "curl $*" >> '${p("calls")}'\n[ -e '${p("neo-answers")}' ]`,
	);
	script("sleep", "exit 0");
	// `runuser -u <user> -- cmd ...`: records the call and runs cmd as the test user
	script(
		"runuser",
		`echo "runuser $*" >> '${p("calls")}'\nshift 2\n[ "$1" = -- ] && shift\nexec "$@"`,
	);
	// no -o/-g off root: copy
	script(
		"install",
		'mode=""; files=(); while [ $# -gt 0 ]; do case "$1" in -m) mode="$2"; shift 2;; -o|-g) shift 2;; *) files+=("$1"); shift;; esac; done\ncp "${files[0]}" "${files[1]}" && chmod "$mode" "${files[1]}"',
	);
	// GNU `mv -T`
	script(
		"mv",
		// GNU `mv -T` replaces the destination even when it is a link to a folder; BSD mv would move into the folder
		'args=(); t=0; for a in "$@"; do if [ "$a" = -T ]; then t=1; else args+=("$a"); fi; done\nif [ "$t" = 1 ]; then dest="${args[${#args[@]}-1]}"; [ -L "$dest" ] && rm -f "$dest"; fi\nexec /bin/mv "${args[@]}"',
	);
	return bin;
}

function env(extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: `${p("bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
		HOME: dir,
		NEO_UPDATE_ROOT: p("root"),
		NEO_UPDATE_OPT: p("opt"),
		NEO_UPDATE_STATE: p("state"),
		NEO_UPDATE_ENV: p("neo.env"),
		NEO_UPDATE_SYSTEMD: p("systemd"),
		NEO_UPDATE_ROOT_UID: uid,
		...extra,
	};
}

const sh = (
	script: string,
	args: string[],
	extra: Record<string, string> = {},
) =>
	spawnSync("bash", [join(dirOfScripts, script), ...args], {
		encoding: "utf8",
		env: env(extra),
	});

const calls = () =>
	existsSync(p("calls"))
		? readFileSync(p("calls"), "utf8").trim().split("\n")
		: [];
const status = () =>
	NeoRunStatusFile.parse(
		JSON.parse(readFileSync(p("root/status.json"), "utf8")),
	);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-update-scripts-"));
	for (const name of ["root", "opt/releases", "state/backups", "systemd"])
		mkdirSync(p(name), { recursive: true });
	writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_BIND=127.0.0.1\n");
	fakeBin();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("update_flags", () => {
	const flags = (probes: string, extra: Record<string, string> = {}) => {
		const r = spawnSync(
			"bash",
			["-c", `. '${join(dirOfScripts, "lib.sh")}'; ${probes}; update_flags`],
			{ encoding: "utf8", env: env(extra) },
		);
		return r.stdout.trim().split("\n");
	};
	const ALL =
		"update_have_cmd() { return 0; }; update_have_file() { return 0; }";
	const NONE =
		"update_have_cmd() { return 1; }; update_have_file() { return 1; }";

	test("a host with every optional part gets only the three flags that are always there", () => {
		expect(flags(ALL)).toEqual(["--yes", "--skip-bridge", "--no-virtio-win"]);
	});

	test("what is not on the host is left out, so the update installs nothing the owner skipped", () => {
		expect(flags(NONE)).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--no-docker",
			"--skip-gateway",
			"--no-cloudflared",
			"--no-nas",
			"--no-tailscale",
		]);
	});

	test("a host that opted out of network flows keeps --no-netflows (I1)", () => {
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_NETFLOWS=off\n");
		expect(flags(ALL)).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--no-netflows",
		]);
	});

	test("a host without the marker gets no --no-netflows, so its first update installs the feature (I1)", () => {
		expect(flags(ALL)).not.toContain("--no-netflows");
		expect(flags(NONE)).not.toContain("--no-netflows");
	});

	test("each probe decides its own flag", () => {
		expect(
			flags(
				'update_have_cmd() { [ "$1" != docker ]; }; update_have_file() { return 0; }',
			),
		).toContain("--no-docker");
		expect(
			flags(
				'update_have_cmd() { return 0; }; update_have_file() { [ "$1" != "$NEO_UPDATE_SYSTEMD/neo-caddy.service" ]; }',
			),
		).toEqual(["--yes", "--skip-bridge", "--no-virtio-win", "--skip-gateway"]);
	});

	test("a host that runs VMs under TCG keeps --allow-tcg", () => {
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_VM_ACCEL=tcg\n");
		expect(flags(ALL)).toContain("--allow-tcg");
	});

	test("never the flags that move the network or fetch the big ISO", () => {
		const list = flags(ALL);
		expect(list).toContain("--skip-bridge");
		expect(list).toContain("--no-virtio-win");
		expect(list.join(" ")).not.toMatch(/--bind|--port|--nic|--login-user/);
	});
});

describe("update_status", () => {
	test("writes JSON the server's schema accepts, 0644, with the text made safe", () => {
		const r = spawnSync(
			"bash",
			[
				"-c",
				`. '${join(dirOfScripts, "lib.sh")}'; update_status ${RUN} update failed 1 ${NEW} 'bad "quote" and \\ back and
newline'`,
			],
			{ encoding: "utf8", env: env() },
		);
		expect(r.status, r.stderr).toBe(0);
		const parsed = status();
		expect(parsed).toMatchObject({
			runId: RUN,
			kind: "update",
			state: "failed",
			exitCode: 1,
			version: NEW,
		});
		expect(parsed.message).not.toMatch(/["\\\n]/);
		expect(statSync(p("root/status.json")).mode & 0o777).toBe(0o644);
		expect(existsSync(p("root/.status.json.tmp"))).toBe(false);
	});

	test("null for an absent exit code and message", () => {
		spawnSync(
			"bash",
			[
				"-c",
				`. '${join(dirOfScripts, "lib.sh")}'; update_status ${RUN} rollback running - ${OLD} -`,
			],
			{ env: env() },
		);
		expect(status()).toMatchObject({
			kind: "rollback",
			state: "running",
			exitCode: null,
			message: null,
		});
	});
});

describe("run.sh", () => {
	/** A staged release whose install.sh records what it was run with and what status.json said at that moment. */
	function stage(installBody: string, version = NEW) {
		const install = p("root/staged/neo/install");
		mkdirSync(install, { recursive: true });
		writeFileSync(p("root/staged/neo/VERSION"), `${version}\n`);
		writeFileSync(
			join(install, "install.sh"),
			`#!/usr/bin/env bash\n${installBody}\n`,
		);
		for (const path of [
			"root/staged",
			"root/staged/neo",
			"root/staged/neo/install",
		])
			chmodSync(p(path), 0o755);
		chmodSync(join(install, "install.sh"), 0o755);
		chmodSync(p("root/staged/neo/VERSION"), 0o644);
	}
	const record = () =>
		`echo "$*" > '${p("install-args")}'; cp '${p("root/status.json")}' '${p("status-during")}'`;

	test("runs the installer with the derived flags, says running while it works, and succeeded when it is done", () => {
		stage(`${record()}\nexit 0`);
		// run.sh asks the real probes (command -v, a file in the unit folder), so the host's own tools must not matter (a CI
		// runner has Docker, a Mac has neither Docker nor the NFS client): every optional part is made present here, and the
		// one flag left to derive is the owner's opt-out of network flows.
		for (const tool of ["docker", "mount.nfs", "tailscale"]) {
			writeFileSync(p(`bin/${tool}`), "#!/bin/bash\nexit 0\n");
			chmodSync(p(`bin/${tool}`), 0o755);
		}
		for (const unit of ["neo-caddy.service", "neo-cloudflared.service"])
			writeFileSync(p(`systemd/${unit}`), "");
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_NETFLOWS=off\n");
		const r = sh("run.sh", [RUN]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("install-args"), "utf8").trim()).toBe(
			"--yes --skip-bridge --no-virtio-win --no-netflows",
		);
		expect(JSON.parse(readFileSync(p("status-during"), "utf8"))).toMatchObject({
			runId: RUN,
			state: "running",
			version: NEW,
		});
		expect(status()).toMatchObject({
			runId: RUN,
			kind: "update",
			state: "succeeded",
			exitCode: 0,
			version: NEW,
			message: null,
		});
		expect(existsSync(p("root/staged"))).toBe(false);
		expect(calls().filter((c) => c.includes("start"))).toEqual([]);
		expect(r.stdout).toContain(`update to ${NEW}`);
	});

	test("a failed installer: status failed with the exit code, the staged tree kept, and neod started again when it is down", () => {
		stage(`${record()}\nexit 7`);
		const r = sh("run.sh", [RUN]);
		expect(r.status).toBe(7);
		expect(status()).toMatchObject({
			state: "failed",
			exitCode: 7,
			message: "The installer failed (exit code 7)",
		});
		expect(existsSync(p("root/staged/neo/VERSION"))).toBe(true);
		expect(calls()).toContain("systemctl start neo.service");
	});

	test("a failed installer with neod still running does not restart it", () => {
		writeFileSync(p("neo-active"), "");
		stage("exit 1");
		sh("run.sh", [RUN]);
		expect(calls().filter((c) => c.includes("start"))).toEqual([]);
		expect(status().state).toBe("failed");
	});

	test("a run id that is not 16 hex digits starts nothing and writes nothing", () => {
		stage(`${record()}\nexit 0`);
		for (const id of [
			"",
			"xyz",
			"0123456789abcdeg",
			"0123456789abcde",
			"../../etc/passwd",
			`${RUN}0`,
		]) {
			const r = sh("run.sh", id === "" ? [] : [id]);
			expect(r.status, id).toBe(2);
		}
		expect(existsSync(p("install-args"))).toBe(false);
		expect(existsSync(p("root/status.json"))).toBe(false);
	});

	test("a staged tree anybody else can write, a link in its place, or a bad VERSION is not run", () => {
		stage(`${record()}\nexit 0`);
		chmodSync(p("root/staged/neo/install/install.sh"), 0o775);
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(status()).toMatchObject({
			state: "failed",
			message: "The staged release is missing or not intact",
		});
		chmodSync(p("root/staged/neo/install/install.sh"), 0o755);
		chmodSync(p("root/staged/neo"), 0o777);
		expect(sh("run.sh", [RUN]).status).toBe(3);
		chmodSync(p("root/staged/neo"), 0o755);
		writeFileSync(p("root/staged/neo/VERSION"), "../../etc\n");
		expect(sh("run.sh", [RUN]).status).toBe(3);
		writeFileSync(p("root/staged/neo/VERSION"), `${NEW}\n`);
		rmSync(p("root/staged/neo/install/install.sh"));
		symlinkSync("/bin/true", p("root/staged/neo/install/install.sh"));
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(existsSync(p("install-args"))).toBe(false);
	});

	test("nothing staged at all", () => {
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(status().state).toBe("failed");
	});
});

describe("rollback.sh", () => {
	function releases() {
		// a Node a release runs on: <release>/node is a link to ../../node-<version> (rollback.sh refuses a release without one)
		mkdirSync(p("opt/node-v1.0.0/bin"), { recursive: true });
		writeFileSync(p("opt/node-v1.0.0/bin/node"), "#!/bin/sh\necho v1.0.0\n");
		chmodSync(p("opt/node-v1.0.0/bin/node"), 0o755);
		for (const v of [OLD, NEW]) {
			mkdirSync(p(`opt/releases/${v}`));
			chmodSync(p(`opt/releases/${v}`), 0o755);
			symlinkSync("../../node-v1.0.0", p(`opt/releases/${v}/node`));
		}
		symlinkSync(`releases/${NEW}`, p("opt/current"));
		utimesSync(
			p(`opt/releases/${OLD}`),
			new Date(2020, 1, 1),
			new Date(2020, 1, 1),
		);
		writeFileSync(p("neo-answers"), "");
	}
	const dbWith = (text: string) => writeFileSync(p("state/neo.db"), text);

	test("no-db: stops neod, points current at the older release, touches it, starts neod, and says succeeded", () => {
		releases();
		const r = sh("rollback.sh", [RUN, OLD, "no-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(statSync(p(`opt/releases/${OLD}`)).mtimeMs).toBeGreaterThan(
			Date.now() - 60_000,
		);
		const order = calls().filter((c) => c.startsWith("systemctl"));
		expect(order.indexOf("systemctl stop neo.service")).toBeGreaterThanOrEqual(
			0,
		);
		expect(order.indexOf("systemctl start neo.service")).toBeGreaterThan(
			order.indexOf("systemctl stop neo.service"),
		);
		// the helper (root, not part of neo.service) is stopped after the swap and before neo starts, so its socket starts it again from the
		// release that runs now (stage 67 does the same on every update)
		const helperStop = order.indexOf("systemctl stop neo-helper.service");
		expect(helperStop).toBeGreaterThan(
			order.indexOf("systemctl stop neo.service"),
		);
		expect(order.indexOf("systemctl start neo.service")).toBeGreaterThan(
			helperStop,
		);
		expect(status()).toMatchObject({
			runId: RUN,
			kind: "rollback",
			state: "succeeded",
			exitCode: 0,
			version: OLD,
		});
	});

	test("with-db: the copy replaces the database while neod is stopped, and the newer release's -wal and -shm go", () => {
		releases();
		dbWith("new data");
		writeFileSync(p("state/neo.db-wal"), "wal");
		writeFileSync(p("state/neo.db-shm"), "shm");
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
		expect(statSync(p("state/neo.db")).mode & 0o777).toBe(0o600);
		expect(existsSync(p("state/neo.db-wal"))).toBe(false);
		expect(existsSync(p("state/neo.db-shm"))).toBe(false);
		// the copy itself is kept
		expect(existsSync(p(`state/backups/pre-update-${OLD}.db`))).toBe(true);
		// the copy lies in neo's folder: it is read with neo's rights, never by root
		expect(calls().some((c) => c.startsWith("runuser -u neo -- "))).toBe(true);
	});

	test("with-db: a link that stands where the copy is written is replaced, not followed", () => {
		releases();
		dbWith("new data");
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "old data");
		writeFileSync(p("elsewhere"), "keep");
		symlinkSync(p("elsewhere"), p("state/neo.db.restore"));
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("elsewhere"), "utf8")).toBe("keep");
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
	});

	test("refuses, before it stops anything, the running release, an unknown one, a missing copy, and bad arguments", () => {
		releases();
		dbWith("new data");
		for (const args of [
			[RUN, NEW, "no-db"],
			[RUN, "0.0.0-nope", "no-db"],
			[RUN, OLD, "with-db"],
			[RUN, "../x", "no-db"],
			[RUN, OLD, "maybe"],
			["bad", OLD, "no-db"],
		]) {
			const r = sh("rollback.sh", args);
			expect(r.status, args.join(" ")).not.toBe(0);
		}
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
	});

	test("a copy that is a link is not used", () => {
		releases();
		writeFileSync(p("elsewhere.db"), "x");
		symlinkSync(p("elsewhere.db"), p(`state/backups/pre-update-${OLD}.db`));
		expect(sh("rollback.sh", [RUN, OLD, "with-db"]).status).toBe(3);
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
	});

	test("a neod that does not answer afterwards is reported as failed", () => {
		releases();
		rmSync(p("neo-answers"));
		const r = sh("rollback.sh", [RUN, OLD, "no-db"]);
		expect(r.status).toBe(5);
		expect(status()).toMatchObject({
			state: "failed",
			exitCode: 5,
			message: expect.stringContaining("did not answer"),
		});
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
	});
});
