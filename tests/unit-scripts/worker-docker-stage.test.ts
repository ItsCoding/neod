import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Stage 72 on a worker (second box), run as install.sh sources it, against stand-ins for Docker, systemd, apt and the network tools.
// The stand-in Docker only exists after the stand-in apt installed it. Every path the stage writes lies in a temporary directory.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
const GOLDEN = fileURLToPath(new URL("./__golden__", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");
const golden = (name: string) => readFileSync(join(GOLDEN, name), "utf8");
const write = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};

const KEY_SHA =
	/^([0-9a-f]{64}) +gpg$/m.exec(read("docker/docker-apt-key.sha256"))?.[1] ??
	"";

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-worker-docker-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Opts {
	role?: "worker" | "panel";
	/** Docker is on the host already, its daemon answering. */
	installed?: boolean;
	/** ... but its daemon is stopped. */
	stopped?: boolean;
	daemonJson?: string;
	env?: string;
	flags?: {
		noDocker?: boolean;
		pool?: string;
		proxy?: string;
		lan?: string;
	};
}

function setup(o: Opts = {}) {
	const dir = mkdtempSync(join(root, "t-"));
	const p = (...s: string[]) => join(dir, ...s);
	mkdirSync(p("fake"), { recursive: true });
	mkdirSync(p("etc/systemd"), { recursive: true });
	mkdirSync(p("etc/apt/sources.list.d"), { recursive: true });
	mkdirSync(p("opt/node/bin"), { recursive: true });
	symlinkSync(process.execPath, p("opt/node/bin/node"));
	write(
		p("etc/neo/neo.env"),
		o.env ??
			`NEO_HOST=real\n${o.role === "panel" ? "" : "NEO_ROLE=worker\n"}NEO_BRIDGE=br0\nNEO_LOGIN_USER=user\n`,
	);
	if (o.installed) write(p("fake/installed"), "");
	if (o.installed && !o.stopped) write(p("fake/running"), "");
	if (o.daemonJson !== undefined)
		write(p("etc/docker/daemon.json"), o.daemonJson);
	write(p("fake/groups-neo"), "neo\n");
	write(p("fake/groups-user"), "user\n");
	const stage = read("stages/72-docker.sh")
		.replaceAll("/etc/docker", p("etc/docker"))
		.replaceAll("/etc/apt", p("etc/apt"))
		.replaceAll("/var/cache/neo-install", p("cache"));
	write(p("72.sh"), stage);
	return { dir, p, o };
}

function run(s: ReturnType<typeof setup>) {
	const { p, o } = s;
	const flags = o.flags ?? {};
	const script = [
		"set -euo pipefail",
		'. "$INSTALL/lib.sh"',
		'HERE="$INSTALL"',
		`NEO_OPT='${p("opt")}'; NEO_ENV_FILE='${p("etc/neo/neo.env")}'; VERSION=1.2.3`,
		`NEO_SYSTEMD_DIR='${p("units")}'; NEO_DOCKER_LIB='${p("lib")}'; NEO_DOCKER_FW_ENV='${p("lib/firewall.env")}'; NEO_DOCKER_FW_UNIT='${p("etc/systemd/neo-docker-firewall.service")}'`,
		`NEO_DOCKER_DROPIN_DIR='${p("etc/systemd/neo.service.d")}'; NEO_DOCKER_DROPIN='${p("etc/systemd/neo.service.d/10-docker.conf")}'`,
		`NEO_STACKS_DIR='${p("srv/stacks")}'; NEO_DATA_DIR='${p("srv/data")}'; NEO_ICLOUD_DIR='${p("srv/icloud")}'; NEO_TAKEOUT_DIR='${p("srv/takeout")}'`,
		`NEO_STACKS_STATE='${p("state/stacks")}'; NEO_DOCKER_STATE='${p("state/docker")}'`,
		`NEO_INSTALL_ROLE=${o.role ?? "worker"}; NEO_RESTART=0; NO_DOCKER=${flags.noDocker ? 1 : 0}`,
		`DOCKER_POOL_ARG='${flags.pool ?? ""}'; DOCKER_PROXY_ARG='${flags.proxy ?? ""}'; DOCKER_LAN_ARG='${flags.lan ?? ""}'`,
		`FAKE='${p("fake")}'; CALLS='${p("calls.log")}'`,
		'log() { echo "log: $*"; }',
		'warn() { echo "warn: $*"; }',
		'die() { echo "die: $*" >&2; exit 99; }',
		'install() { local a=() d=0 m=; while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; -m) m="$2"; shift 2 ;; -d) d=1; shift ;; *) a+=("$1"); shift ;; esac; done; if [ "$d" = 1 ]; then for x in "${a[@]}"; do mkdir -p "$x"; [ -z "$m" ] || chmod "$m" "$x"; done; else cp "${a[0]}" "${a[1]}"; [ -z "$m" ] || chmod "$m" "${a[1]}"; fi; }',
		"chown() { :; }",
		"chgrp() { :; }",
		'mountpoint() { [ -e "$FAKE/mounted" ]; }',
		'findmnt() { cat "$FAKE/mounted"; }',
		`NEO_DATA_DISKS_ROOT='${p("disks")}'`,
		'command() { if [ "$1" = -v ] && [ "$2" = docker ]; then [ -e "$FAKE/installed" ]; return; fi; builtin command "$@"; }',
		'systemctl() { echo "systemctl $*" >>"$CALLS"; local unit="${!#}"; case "$1" in is-active) case "$unit" in docker.service) [ -e "$FAKE/running" ] ;; neo-docker-firewall.service) [ -e "$FAKE/fw" ] ;; esac; return ;; start | restart) case "$unit" in docker.service) : >"$FAKE/running" ;; neo-docker-firewall.service) : >"$FAKE/fw" ;; esac ;; esac; return 0; }',
		'apt-get() { echo "apt-get $*" >>"$CALLS"; case " $* " in *" docker-ce "*) : >"$FAKE/installed"; : >"$FAKE/running" ;; esac; }',
		[
			"docker() {",
			'echo "docker $*" >>"$CALLS"',
			'case "$1 ${2:-}" in',
			'"compose version") echo 2.40.0; return 0 ;;',
			"esac",
			'[ -e "$FAKE/running" ] || return 1',
			'case "$1 ${2:-}" in',
			'"version "*) echo 28.5.1 ;;',
			'"info "*) echo "{}" ;;',
			'"network inspect") if [ "$3" = bridge ]; then echo 172.17.0.0/16; else [ -e "$FAKE/proxy" ] || return 1; case "$*" in *Subnet*) cat "$FAKE/proxy" ;; *Internal*) echo true ;; esac; fi ;;',
			'"network create") local a; for a in "$@"; do case "$prev" in --subnet) echo "$a" >"$FAKE/proxy" ;; esac; prev="$a"; done ;;',
			'"image inspect") return 1 ;;',
			"esac",
			"}",
		].join("\n"),
		"prev=",
		'iptables() { [ -e "$FAKE/fw" ] || return 1; [ "$*" != "-S DOCKER-USER" ] || printf "%s\\n" "-N DOCKER-USER" "-A DOCKER-USER -j NEO-DOCKER"; }',
		'ip() { case "$*" in *"route show default"*) echo "default via 192.168.1.1 dev br0" ;; *"route show table all"*) echo "192.168.1.0/24 dev br0 proto kernel" ;; *"route get"*) echo "1.1.1.1 via 192.168.1.1 dev br0 src 192.168.1.20" ;; esac; }',
		`sha256sum() { echo "${KEY_SHA}  $1"; }`,
		'curl() { while [ $# -gt 0 ]; do [ "$1" != -o ] || : >"$2"; shift; done; }',
		'gpg() { printf "%s\\n" "pub:-:4096:1:0:0" "fpr:::::::::$NEO_DOCKER_KEY_FPR:"; }',
		"dpkg() { echo arm64; }",
		"getent() { return 0; }",
		'groupadd() { echo "groupadd $*" >>"$CALLS"; }',
		'id() { if [ "$1" = -nG ]; then cat "$FAKE/groups-$2"; else echo 998; fi; }',
		'usermod() { echo "usermod $*" >>"$CALLS"; echo "$(cat "$FAKE/groups-$3") $2" >"$FAKE/groups-$3"; }',
		// gpasswd -d <user> <group>
		'gpasswd() { echo "gpasswd $*" >>"$CALLS"; local g; g=" $(cat "$FAKE/groups-$2") "; echo ${g/ $3 / } >"$FAKE/groups-$2"; }',
		`. '${p("72.sh")}'`,
		"echo STAGE_DONE",
	].join("\n");
	rmSync(p("calls.log"), { force: true });
	const r = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, INSTALL },
	});
	const calls = existsSync(p("calls.log"))
		? readFileSync(p("calls.log"), "utf8").trim().split("\n")
		: [];
	return { ...r, calls };
}

const envOf = (s: ReturnType<typeof setup>) =>
	readFileSync(s.p("etc/neo/neo.env"), "utf8");
const text = (s: ReturnType<typeof setup>, path: string) =>
	readFileSync(s.p(path), "utf8");
const restartsDocker = "systemctl restart docker.service";
const startsFirewall = "systemctl restart neo-docker-firewall.service";
const installsDocker = (l: string) =>
	l.startsWith("apt-get install") && l.includes("docker-ce");

describe("stage 72 on a worker: a box that gets Docker", () => {
	test("the firewall is in place before the Docker package; daemon.json and the firewall settings are the golden files", () => {
		const s = setup();
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("STAGE_DONE");
		const firewall = r.calls.indexOf(startsFirewall);
		const packages = r.calls.findIndex(installsDocker);
		expect(firewall).toBeGreaterThan(-1);
		expect(packages).toBeGreaterThan(firewall);
		expect(text(s, "etc/docker/daemon.json")).toBe(
			golden("worker-daemon.json"),
		);
		expect(text(s, "lib/firewall.env")).toBe(golden("worker-firewall.env"));
		expect(r.calls.join("\n")).toContain(
			"docker network create --driver bridge --internal --subnet 172.30.0.0/16",
		);
		expect(r.calls).toContain("usermod -aG docker neo");
		expect(r.calls).toContain("usermod -aG neo-stacks neo");
		expect(r.calls).toContain("usermod -aG neo-stacks user");
		for (const line of [
			"NEO_DOCKER=1",
			"NEO_DOCKER_PROXY_SUBNET=172.30.0.0/16",
			"NEO_DOCKER_LAN_SUBNET=172.29.0.0/16",
			"NEO_DOCKER_POOL=172.20.0.0/14",
			"NEO_LAN_IP=192.168.1.20",
		])
			expect(envOf(s)).toContain(`${line}\n`);
		for (const dir of ["srv/stacks", "state/stacks", "state/docker"])
			expect(existsSync(s.p(dir)), dir).toBe(true);
	});

	test("nothing of the panel: no neo.service drop-in, no restic image, no worker images", () => {
		const s = setup();
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(existsSync(s.p("etc/systemd/neo.service.d"))).toBe(false);
		expect(envOf(s)).not.toContain("NEO_RESTIC_IMAGE");
		expect(r.calls.filter((l) => /^docker (pull|build|image)/.test(l))).toEqual(
			[],
		);
	});

	test("box 1's ranges, passed by the setup command, are the ones the box gets", () => {
		const s = setup({
			flags: {
				pool: "10.210.0.0/16",
				proxy: "10.211.0.0/16",
				lan: "10.212.0.0/16",
			},
		});
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(text(s, "etc/docker/daemon.json")).toContain("10.210.0.0/16");
		expect(text(s, "lib/firewall.env")).toContain(
			"LAN_ALLOWED=10.212.0.0/16\n",
		);
		expect(envOf(s)).toContain("NEO_DOCKER_PROXY_SUBNET=10.211.0.0/16\n");
	});

	test("a second run (every later update) changes and restarts nothing", () => {
		const s = setup();
		expect(run(s).status).toBe(0);
		const before = [envOf(s), text(s, "etc/docker/daemon.json")];
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("docker: no change");
		expect(
			r.calls.filter((l) =>
				/^(systemctl (re)?start|apt-get|usermod|docker network create)/.test(l),
			),
		).toEqual([]);
		expect([envOf(s), text(s, "etc/docker/daemon.json")]).toEqual(before);
	});
});

describe("stage 72 on a worker that had Docker before neod set it up", () => {
	const owners = '{"log-driver":"journald"}\n';

	test("daemon.json gets the missing keys, and the firewall is in place before Docker restarts", () => {
		const s = setup({ installed: true, daemonJson: owners });
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.calls.indexOf(startsFirewall)).toBeGreaterThan(-1);
		expect(r.calls.indexOf(restartsDocker)).toBeGreaterThan(
			r.calls.indexOf(startsFirewall),
		);
		expect(r.calls.some(installsDocker)).toBe(false);
		expect(JSON.parse(text(s, "etc/docker/daemon.json"))["log-driver"]).toBe(
			"journald",
		);
	});

	test("a stopped Docker is only started after the firewall is in place", () => {
		const s = setup({ installed: true, stopped: true });
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const start = r.calls.indexOf("systemctl start docker.service");
		expect(r.calls.indexOf(startsFirewall)).toBeGreaterThan(-1);
		expect(start).toBeGreaterThan(r.calls.indexOf(startsFirewall));
	});

	test("an unchanged daemon.json restarts Docker not at all", () => {
		const s = setup({
			installed: true,
			daemonJson: golden("worker-daemon.json"),
		});
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.calls.filter((l) => l.includes(restartsDocker))).toEqual([]);
	});

	test("the daemon is restarted in one place only: when daemon.json changed", () => {
		const stage = read("stages/72-docker.sh");
		const restarts = stage.match(/systemctl (re|try-re)start docker/g) ?? [];
		expect(restarts).toHaveLength(1);
		expect(stage).toMatch(
			/if \[ "\$docker_daemon_json_state" = changed \]; then[\s\S]{0,200}?systemctl restart docker\.service/,
		);
	});
});

describe("stage 72 while the data disk with Docker's images is away", () => {
	const STORE = "disks/disk2/neod/docker/containerd/something";
	const away = (dropIn = true) => {
		const s = setup({
			role: "panel",
			installed: true,
			stopped: true,
			daemonJson: golden("worker-daemon.json"),
			env: "NEO_HOST=real\nNEO_BRIDGE=br0\nNEO_LOGIN_USER=user\nNEO_DOCKER=1\n",
		});
		write(
			s.p("units/neo-docker-store.service"),
			"# written by neo-helper\nExecStart=/usr/local/lib/neo/docker/neo-docker-store.sh up disk2 /dev/disk/by-uuid/x\n",
		);
		if (dropIn)
			write(
				s.p("units/containerd.service.d/60-neo-docker-store.conf"),
				"[Unit]\n",
			);
		return s;
	};

	test("an update goes on: Docker is neither started nor waited for, every file is written, and the reason is said", () => {
		const s = away();
		write(
			s.p("lib/firewall.env"),
			'POOLS="172.18.0.0/16 172.20.0.0/14 172.30.0.0/16"\n',
		);
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("STAGE_DONE");
		expect(r.stdout).toMatch(
			/warn: Docker does not run: its images are on the data disk at \/srv\/disks\/disk2, which is not connected or does not work/,
		);
		expect(r.calls.join("\n")).not.toMatch(
			/systemctl (re)?start docker|docker (network create|pull|build)/,
		);
		expect(existsSync(s.p("lib/neo-docker-store.sh"))).toBe(true);
		expect(text(s, "etc/systemd/neo.service.d/10-docker.conf")).toContain(
			"DOCKER_CONFIG=",
		);
		expect(envOf(s)).toContain("NEO_RESTIC_IMAGE=");
		// the network of Docker's own bridge cannot be asked now: the rules keep the one they had
		expect(text(s, "lib/firewall.env")).toContain('POOLS="172.18.0.0/16 ');
	});

	test.each([
		["can only be read", "ro,nosuid,nodev,noatime", true],
		["was shut down after errors", "rw,nosuid,nodev,shutdown", true],
		["cannot be read any more", "rw,nosuid,nodev", false],
	])(
		"a disk that is still mounted and %s is the same",
		(_, options, readable) => {
			const s = away();
			write(s.p("fake/mounted"), `${options}\n`);
			if (readable) write(s.p(STORE), "");
			const r = run(s);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(r.stdout).toMatch(
				/disk2, which is not connected or does not work/,
			);
			expect(r.calls.join("\n")).not.toContain("systemctl start docker");
		},
	);

	test("only then: Docker that answers is used as always, a stopped one is started when its disk is there or it has none", () => {
		const [running, connected, without] = [away(), away(), away(false)];
		write(running.p("fake/running"), "");
		write(connected.p("fake/mounted"), "rw,nosuid,nodev,noatime\n");
		write(connected.p(STORE), "");
		for (const s of [running, connected, without]) {
			const r = run(s);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(r.stdout).not.toContain("is not connected");
			expect(r.calls.join("\n")).toContain("docker network create");
		}
	});

	test("the check after the update says the same instead of failing, before it asks Docker anything", () => {
		const verify = read("verify.sh");
		const at = verify.indexOf('docker_away="$(docker_store_away)"; then');
		expect(at).toBeGreaterThan(-1);
		expect(verify.slice(at, at + 700)).toMatch(
			/^[^\n]*\n\twarn_check "Docker does not run[^\n]*\nelif [^\n]*NEO_DOCKER[^\n]*\n\tdocker_engine_verify/,
		);
	});
});

describe("stage 72 with --no-docker", () => {
	test("a worker records the choice, so no later update installs Docker", () => {
		const s = setup({ flags: { noDocker: true } });
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("docker skipped (--no-docker)");
		expect(envOf(s)).toContain("NEO_DOCKER=0\n");
		expect(r.calls).toEqual([]);
	});

	test("a panel is left as before: nothing is recorded", () => {
		const s = setup({ role: "panel", flags: { noDocker: true } });
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(envOf(s)).not.toContain("NEO_DOCKER");
	});
});

// Stage 20 of an earlier run (rolled back, or before the owner removed Docker) may have put neo into the group docker, and verify.sh
// refuses that group unless NEO_DOCKER=1: a run that skips Docker has to take both back, or every later update rolls back.
describe("stage 72 on a worker that skips Docker after an earlier run", () => {
	const env = (record: string) =>
		`NEO_HOST=real\nNEO_ROLE=worker\n${record}NEO_LOGIN_USER=user\n`;
	const skip = (o: Opts) => {
		const s = setup({ flags: { noDocker: true }, ...o });
		writeFileSync(s.p("fake/groups-neo"), "neo libvirt docker\n");
		chmodSync(s.p("etc/neo/neo.env"), 0o640);
		const before = statSync(s.p("etc/neo/neo.env"));
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const after = statSync(s.p("etc/neo/neo.env"));
		// rewritten in place: the file keeps its owner, group and mode (root:neo 0640)
		expect([after.ino, after.mode]).toEqual([before.ino, before.mode]);
		return { s, r, groups: text(s, "fake/groups-neo").trim().split(" ") };
	};

	test.each([
		["an update after a failed one, opted out in neo.env", "NEO_DOCKER=0\n"],
		["the setup command again with --no-docker", ""],
		["an update after the owner removed Docker", "NEO_DOCKER=1\n"],
	])("%s: records 0 and takes neo out of the group docker", (_name, record) => {
		const { s, groups } = skip({ env: env(record) });
		expect(envOf(s).match(/^NEO_DOCKER=.*$/gm)).toEqual(["NEO_DOCKER=0"]);
		expect(groups).toEqual(["neo", "libvirt"]);
		expect(envOf(s)).toContain("NEO_LOGIN_USER=user\n");
	});

	test("a box that runs with NEO_DOCKER=1 and has Docker keeps its record and the group", () => {
		const { s, r, groups } = skip({
			env: env("NEO_DOCKER=1\n"),
			installed: true,
		});
		expect(envOf(s)).toBe(env("NEO_DOCKER=1\n"));
		expect(groups).toEqual(["neo", "libvirt", "docker"]);
		expect(r.calls).toEqual([]);
	});

	test("a panel keeps its group whatever the flags say", () => {
		const { r, groups } = skip({ role: "panel" });
		expect(groups).toContain("docker");
		expect(r.calls).toEqual([]);
	});
});

describe("stage 72 on the panel stays as it was", () => {
	test("the neo.service drop-in and the restic image are still there, and Docker is installed after the firewall", () => {
		const s = setup({ role: "panel" });
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.calls.findIndex(installsDocker)).toBeGreaterThan(
			r.calls.indexOf(startsFirewall),
		);
		expect(text(s, "etc/systemd/neo.service.d/10-docker.conf")).toContain(
			"ReadWritePaths=",
		);
		expect(envOf(s)).toMatch(/NEO_RESTIC_IMAGE=.+@sha256:[0-9a-f]{64}\n/);
		expect(r.calls.some((l) => l.startsWith("docker pull"))).toBe(true);
	});

	test("Docker that is already there gets no firewall step before the daemon settings, as before", () => {
		const s = setup({
			role: "panel",
			installed: true,
			daemonJson: '{"log-driver":"journald"}\n',
		});
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.calls.indexOf(restartsDocker)).toBeGreaterThan(-1);
		expect(r.calls.indexOf(restartsDocker)).toBeLessThan(
			r.calls.indexOf(startsFirewall),
		);
	});
});
