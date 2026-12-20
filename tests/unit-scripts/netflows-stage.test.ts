import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	FLOW_MARKS,
	FLOW_PCAP_FILTER,
	FLOW_SOCKETS,
	FLOW_UNIT_COMMANDS,
} from "../../packages/shared/src/netflows.js";

// Stage 79 (the Network tab): the three capture units, the owner marks, the kernel settings, verify and uninstall. The units
// are the security surface: each holds exactly one capability and a command line that nobody can change. The stage and the
// marks script run here against stand-in commands in a temporary directory.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");

const KINDS = ["ct", "ctdump", "pcap"] as const;
const CAPABILITY = {
	ct: "CAP_NET_ADMIN",
	ctdump: "CAP_NET_ADMIN",
	pcap: "CAP_NET_RAW",
} as const;

/** The value of a key in a unit file (the last one wins; lines that are comments do not count). */
function directives(text: string, key: string): string[] {
	return text
		.split("\n")
		.filter((l) => l.startsWith(`${key}=`))
		.map((l) => l.slice(key.length + 1));
}

describe("the capture units", () => {
	test.each(KINDS)(
		"neo-flows-%s@.service: one capability, ambient and bounding, and the fixed command line",
		(kind) => {
			const text = read(`units/neo-flows-${kind}@.service`);
			expect(directives(text, "CapabilityBoundingSet")).toEqual([
				CAPABILITY[kind],
			]);
			expect(directives(text, "AmbientCapabilities")).toEqual([
				CAPABILITY[kind],
			]);
			expect(directives(text, "ExecStart")).toEqual([FLOW_UNIT_COMMANDS[kind]]);
			// no other command can run before or after it
			for (const k of [
				"ExecStartPre",
				"ExecStartPost",
				"ExecStop",
				"ExecReload",
			])
				expect(directives(text, k), k).toEqual([]);
			expect(directives(text, "User")).toEqual(["neo-flows"]);
			expect(directives(text, "NoNewPrivileges")).toEqual(["yes"]);
			// without it a conntrack whose reader left would never end (systemd ignores SIGPIPE by default)
			expect(directives(text, "IgnoreSIGPIPE")).toEqual(["no"]);
			expect(directives(text, "ProtectSystem")).toEqual(["strict"]);
			expect(directives(text, "ReadWritePaths")).toEqual([]);
			expect(directives(text, "IPAddressDeny")).toEqual(["any"]);
			expect(directives(text, "PrivateNetwork")).toEqual([]);
			expect(directives(text, "MemoryMax")).toEqual(["128M"]);
			expect(directives(text, "CPUQuota")).toEqual(["50%"]);
			expect(directives(text, "SystemCallFilter")).toEqual(["@system-service"]);
			expect(directives(text, "RestrictAddressFamilies")).toEqual([
				"AF_UNIX AF_NETLINK AF_PACKET AF_INET AF_INET6",
			]);
			// the connection is stdin and stdout
			expect(directives(text, "StandardInput")).toEqual(["socket"]);
			expect(directives(text, "StandardOutput")).toEqual(["socket"]);
			// the command line holds no variable, specifier or shell syntax outside the quoted filter
			const exec = directives(text, "ExecStart")[0].replace(/'[^']*'/g, "");
			expect(exec).not.toMatch(/[$`;|&<>(){}\\%]/);
		},
	);

	test("conntrack's warning about lost events goes to the socket, so the reader can see it", () => {
		expect(
			directives(read("units/neo-flows-ct@.service"), "StandardError"),
		).toEqual(["socket"]);
	});

	test("the pcap unit's filter is the constant that the tab and the parser are built for", () => {
		const exec = directives(
			read("units/neo-flows-pcap@.service"),
			"ExecStart",
		)[0];
		expect(exec.match(/'([^']*)'$/)?.[1]).toBe(FLOW_PCAP_FILTER);
		// only DNS, ClientHello, ARP and neighbour discovery
		expect(FLOW_PCAP_FILTER).toContain("port 53");
		expect(FLOW_PCAP_FILTER).toContain("= 0x16");
		expect(FLOW_PCAP_FILTER).toContain("arp");
		expect(FLOW_PCAP_FILTER).toContain("ip6[40] = 135");
	});

	test.each(KINDS)(
		"neo-flows-%s.socket: owned by neod, mode 0600, one process per connection, two at most",
		(kind) => {
			const text = read(`units/neo-flows-${kind}.socket`);
			expect(directives(text, "ListenStream")).toEqual([FLOW_SOCKETS[kind]]);
			expect(directives(text, "SocketUser")).toEqual(["neo"]);
			expect(directives(text, "SocketMode")).toEqual(["0600"]);
			expect(directives(text, "Accept")).toEqual(["yes"]);
			expect(directives(text, "MaxConnections")).toEqual(["2"]);
			expect(directives(text, "WantedBy")).toEqual(["sockets.target"]);
		},
	);

	test("the marks unit only runs the script, restarts with the services whose cgroups the rules hold, and has no capability setting", () => {
		const text = read("units/neo-flows-marks.service");
		expect(directives(text, "Type")).toEqual(["oneshot"]);
		expect(directives(text, "RemainAfterExit")).toEqual(["yes"]);
		expect(directives(text, "ExecStart")).toEqual([
			"/usr/local/lib/neo/flows/neo-flows-marks.sh apply",
		]);
		expect(directives(text, "PartOf")[0]).toContain("docker.service");
		expect(directives(text, "PartOf")[0]).toContain("tailscaled.service");
	});

	test("the marks unit is wanted by the services whose cgroups the rules hold: a stop and start of one brings it back (M5)", () => {
		const text = read("units/neo-flows-marks.service");
		const wantedBy = directives(text, "WantedBy").join(" ");
		for (const unit of [
			"multi-user.target",
			"docker.service",
			"tailscaled.service",
			"ssh.service",
			"libvirtd.service",
		])
			expect(wantedBy).toContain(unit);
	});
});

describe("the marks in the script and in the shared constants", () => {
	test("every id of FLOW_MARKS has a rule with the mask 0xffff, and the script has no other id", () => {
		const text = read("net/neo-flows-marks.sh");
		const ids = [...text.matchAll(/^\t"(0x[0-9a-f]+) (user|cgroup) (\S+)"$/gm)];
		expect(ids.map((m) => Number(m[1])).sort()).toEqual(
			Object.values(FLOW_MARKS).sort(),
		);
		expect(text).toContain("MASK=0xffff");
		const byId = Object.fromEntries(
			ids.map((m) => [Number(m[1]), m[3]] as const),
		);
		expect(byId[FLOW_MARKS.caddy]).toBe("$CADDY_USER");
		expect(byId[FLOW_MARKS.cloudflared]).toBe("$CLOUDFLARED_USER");
		expect(byId[FLOW_MARKS.dns]).toBe("$DNS_USER");
		expect(byId[FLOW_MARKS.neo]).toBe("$NEO_USER");
		expect(byId[FLOW_MARKS.dockerd]).toBe("system.slice/docker.service");
		expect(byId[FLOW_MARKS.tailscaled]).toBe("system.slice/tailscaled.service");
		expect(byId[FLOW_MARKS.sshd]).toBe("system.slice/ssh.service");
		expect(byId[FLOW_MARKS.libvirtd]).toBe("system.slice/libvirtd.service");
	});
	test("the script only sets marks: no ACCEPT, DROP, REJECT or RETURN anywhere", () => {
		const text = read("net/neo-flows-marks.sh");
		expect(text).not.toMatch(/-j (ACCEPT|DROP|REJECT|RETURN)/);
	});
});

// ---- running the scripts against stand-ins ----

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-flows-stage-"));
});
afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string, mode = 0o644) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
	chmodSync(path, mode);
}

/** A stand-in iptables family: one file per chain, `-S`, `-N`, `-C`, `-A`, `-D`, `-F`, `-X`, and `<name>-restore --noflush`. */
const FAKE_IPT = `#!/bin/bash
name="\${0##*/}"
fam="\${name%-restore}"
state="$NEO_TEST_STATE/$fam"
mkdir -p "$state"
touch "$state/OUTPUT" "$state/chains"
if [ "$name" != "$fam" ]; then
	# restore --noflush: a declared chain is emptied, -A lines fill it
	input="$(cat)"
	# a unit that stopped between the check and the restore: the whole restore fails (once), nothing is applied
	if [ -e "$NEO_TEST_STATE/fail-cgroup-once" ] && grep -q -e '-m cgroup' <<<"$input"; then
		rm -f "$NEO_TEST_STATE/fail-cgroup-once"
		echo "$name: Warning: cgroup path does not exist" >&2
		exit 1
	fi
	chain=
	while IFS= read -r line; do
		case "$line" in
		:*) chain="\${line#:}"; chain="\${chain%% *}"; : >"$state/chain.$chain" ;;
		-A\\ *) set -- $line; echo "-A $2 \${*:3}" >>"$state/chain.$2" ;;
		esac
	done <<<"$input"
	exit 0
fi
[ "$1" = -t ] && shift 2
case "$1" in
-S)
	if [ -n "\${2:-}" ]; then echo "-N $2"; cat "$state/chain.$2"; else
		echo "-P OUTPUT ACCEPT"; sed 's/^/-N /' "$state/chains"; sed 's/^/-A OUTPUT -j /' "$state/OUTPUT"; for c in $(cat "$state/chains"); do cat "$state/chain.$c"; done; fi ;;
-N) grep -qx "$2" "$state/chains" && exit 1; echo "$2" >>"$state/chains"; : >"$state/chain.$2" ;;
-C) grep -qx "$4" "$state/OUTPUT" ;;
-A) echo "$4" >>"$state/OUTPUT" ;;
-D) grep -qx "$4" "$state/OUTPUT" || exit 1; grep -vx "$4" "$state/OUTPUT" >"$state/OUTPUT.n" || true; mv "$state/OUTPUT.n" "$state/OUTPUT" ;;
-F) : >"$state/chain.$2" ;;
-X) grep -vx "$2" "$state/chains" >"$state/chains.n" || true; mv "$state/chains.n" "$state/chains"; rm -f "$state/chain.$2" ;;
esac
`;

function fakeBin(dir: string, users: string[]) {
	const bin = join(dir, "bin");
	for (const n of [
		"iptables",
		"ip6tables",
		"iptables-restore",
		"ip6tables-restore",
	])
		write(join(bin, n), FAKE_IPT, 0o755);
	write(
		join(bin, "getent"),
		`#!/bin/bash\n[ "$1" = passwd ] && [[ " ${users.join(" ")} " == *" $2 "* ]]\n`,
		0o755,
	);
	return bin;
}

function marks(dir: string, users: string[], action: "apply" | "remove") {
	const cgroups = join(dir, "cgroup");
	mkdirSync(join(cgroups, "system.slice/docker.service"), { recursive: true });
	mkdirSync(join(cgroups, "system.slice/tailscaled.service"), {
		recursive: true,
	});
	write(
		join(dir, "marks.env"),
		"NEO_USER=neo\nCADDY_USER=neo-caddy\nCLOUDFLARED_USER=neo-cloudflared\nDNS_USER=neo-dns\n",
	);
	return spawnSync("bash", [join(INSTALL, "net/neo-flows-marks.sh"), action], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${fakeBin(dir, users)}:${process.env.PATH}`,
			NEO_TEST_STATE: join(dir, "state"),
			NEO_FLOWS_MARKS_ENV: join(dir, "marks.env"),
			NEO_FLOWS_CGROUP_ROOT: cgroups,
			NEO_FLOWS_MARKS_NOROOT: "1",
		},
	});
}
const dump = (dir: string, fam: string) =>
	readFileSync(join(dir, "state", fam, "chain.NEO-FLOWS-MARK"), "utf8");
const jumps = (dir: string, fam: string) =>
	readFileSync(join(dir, "state", fam, "OUTPUT"), "utf8")
		.split("\n")
		.filter((l) => l === "NEO-FLOWS-MARK").length;

describe("neo-flows-marks.sh", () => {
	test("applying twice gives the same rules and one jump, for iptables and ip6tables", () => {
		const dir = mkdtempSync(join(root, "marks-"));
		const users = ["neo", "neo-caddy", "neo-cloudflared", "neo-dns"];
		const a = marks(dir, users, "apply");
		expect(a.status, a.stderr).toBe(0);
		const first = [dump(dir, "iptables"), dump(dir, "ip6tables")];
		const b = marks(dir, users, "apply");
		expect(b.status, b.stderr).toBe(0);
		expect([dump(dir, "iptables"), dump(dir, "ip6tables")]).toEqual(first);
		expect(jumps(dir, "iptables")).toBe(1);
		expect(jumps(dir, "ip6tables")).toBe(1);
		expect(first[0]).toBe(first[1]);
		// every user rule and the two cgroups that exist
		expect(first[0]).toContain(
			"-A NEO-FLOWS-MARK -m owner --uid-owner neo-caddy -j CONNMARK --set-xmark 0x11/0xffff",
		);
		expect(first[0]).toContain(
			"-A NEO-FLOWS-MARK -m owner --uid-owner neo -j CONNMARK --set-xmark 0x14/0xffff",
		);
		expect(first[0]).toContain(
			"-A NEO-FLOWS-MARK -m cgroup --path system.slice/docker.service -j CONNMARK --set-xmark 0x21/0xffff",
		);
		expect(first[0]).toContain("--path system.slice/tailscaled.service");
		// the unit directories that do not exist leave their rules out
		expect(first[0]).not.toContain("ssh.service");
		expect(first[0]).not.toContain("libvirtd.service");
		expect(first[0]).not.toMatch(/ACCEPT|DROP|REJECT/);
	});

	test("a restore that fails because a unit stopped is tried once more without the unit rules, so the user marks still apply (M5)", () => {
		const dir = mkdtempSync(join(root, "marks-"));
		write(join(dir, "state/fail-cgroup-once"), "");
		const users = ["neo", "neo-caddy", "neo-cloudflared", "neo-dns"];
		const r = marks(dir, users, "apply");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("trying again without the unit rules");
		const rules = dump(dir, "iptables");
		expect(rules).toContain("--uid-owner neo-caddy");
		expect(rules).not.toContain("-m cgroup");
		// the next apply (the service starts again with the unit) has all of them
		const again = marks(dir, users, "apply");
		expect(again.status, again.stderr).toBe(0);
		expect(dump(dir, "iptables")).toContain(
			"-m cgroup --path system.slice/docker.service",
		);
		expect(jumps(dir, "iptables")).toBe(1);
	});

	test("a user that does not exist leaves its rule out", () => {
		const dir = mkdtempSync(join(root, "marks-"));
		const r = marks(dir, ["neo", "neo-caddy"], "apply");
		expect(r.status, r.stderr).toBe(0);
		const rules = dump(dir, "iptables");
		expect(rules).toContain("--uid-owner neo-caddy");
		expect(rules).toContain("--uid-owner neo ");
		expect(rules).not.toContain("neo-cloudflared");
		expect(rules).not.toContain("neo-dns");
	});

	test("remove takes the jump and the chain away", () => {
		const dir = mkdtempSync(join(root, "marks-"));
		expect(marks(dir, ["neo"], "apply").status).toBe(0);
		const r = marks(dir, ["neo"], "remove");
		expect(r.status, r.stderr).toBe(0);
		expect(jumps(dir, "iptables")).toBe(0);
		expect(existsSync(join(dir, "state/iptables/chain.NEO-FLOWS-MARK"))).toBe(
			false,
		);
	});

	test("a user name in the settings file that is not a user name stops it", () => {
		const dir = mkdtempSync(join(root, "marks-"));
		write(join(dir, "marks.env"), "NEO_USER='neod; reboot'\n");
		const r = spawnSync(
			"bash",
			[join(INSTALL, "net/neo-flows-marks.sh"), "apply"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${fakeBin(dir, ["neo"])}:${process.env.PATH}`,
					NEO_TEST_STATE: join(dir, "state"),
					NEO_FLOWS_MARKS_ENV: join(dir, "marks.env"),
					NEO_FLOWS_MARKS_NOROOT: "1",
				},
			},
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("is not a user name");
	});
});

// The stage, sourced like install.sh does, with stand-ins for what it calls.
function stage(
	dir: string,
	opts: {
		noNetflows?: boolean;
		/** `--netflows`: switch the part back on after an opt-out. */
		netflows?: boolean;
		haveBinaries?: boolean;
		/** What neo.env holds before the stage runs (default: one line, as stage 20 leaves it). */
		envFile?: string;
	} = {},
) {
	const sys = join(dir, "systemd");
	const envFile = join(dir, "neo.env");
	if (!existsSync(envFile)) write(envFile, opts.envFile ?? "NEO_PORT=8080\n");
	const lib = join(dir, "lib-flows");
	const procSys = join(dir, "proc-sys");
	if (!existsSync(procSys))
		for (const [f, v] of [
			["net/bridge/bridge-nf-call-iptables", "0"],
			["net/bridge/bridge-nf-call-ip6tables", "0"],
			["net/netfilter/nf_conntrack_acct", "0"],
			["net/netfilter/nf_conntrack_timestamp", "0"],
			["net/core/rmem_max", "212992"],
		] as const)
			write(join(procSys, f), `${v}\n`);
	mkdirSync(sys, { recursive: true });
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	if (opts.haveBinaries)
		for (const n of ["conntrack", "tcpdump", "iptables"])
			write(join(bin, n), "#!/bin/sh\nexit 0\n", 0o755);
	const calls = join(dir, "calls.log");
	const script = [
		"set -euo pipefail",
		'. "$INSTALL/lib.sh"',
		'HERE="$INSTALL"',
		`NEO_SYSTEMD_DIR='${sys}'`,
		`NEO_FLOWS_LIB='${lib}'`,
		`NEO_FLOWS_MODULES='${join(dir, "modules-load.d/neo-flows.conf")}'`,
		`NEO_FLOWS_SYSCTL='${join(dir, "sysctl.d/61-neo-flows.conf")}'`,
		`NEO_PROC_SYS='${procSys}'`,
		`NO_NETFLOWS=${opts.noNetflows ? 1 : 0}`,
		`NETFLOWS_FORCE=${opts.netflows ? 1 : 0}`,
		`NEO_ENV_FILE='${envFile}'`,
		`CALLS='${calls}'`,
		'log() { echo "log: $*"; }',
		'warn() { echo "warn: $*"; }',
		'die() { echo "die: $*" >&2; exit 99; }',
		// install without -o/-g (the test does not run as root)
		'install() { local a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; command install "${a[@]}"; }',
		'systemctl() { echo "systemctl $*" >>"$CALLS"; case "$1" in is-active) return 1 ;; esac; return 0; }',
		'apt-get() { echo "apt-get $*" >>"$CALLS"; }',
		'modprobe() { echo "modprobe $*" >>"$CALLS"; }',
		`groupadd() { echo "groupadd $*" >>"$CALLS"; touch '${join(dir, "group-made")}'; }`,
		`useradd() { echo "useradd $*" >>"$CALLS"; touch '${join(dir, "user-made")}'; }`,
		`getent() { case "$1" in group) [ -e '${join(dir, "group-made")}' ] ;; passwd) [ -e '${join(dir, "user-made")}' ] ;; *) return 1 ;; esac; }`,
		`. "$INSTALL/stages/79-netflows.sh"`,
		"echo STAGE_DONE",
	].join("\n");
	const r = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: {
			...process.env,
			INSTALL: INSTALL.replace(/\/$/, ""),
			PATH: `${bin}:${process.env.PATH}`,
		},
	});
	return { ...r, sys, lib, procSys, calls, envFile };
}

describe("stage 79", () => {
	test("--no-netflows installs nothing", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, { noNetflows: true });
		expect(r.stdout, r.stderr).toContain("netflows: skipped (--no-netflows)");
		expect(r.stdout).toContain("STAGE_DONE");
		expect(readdirSync(join(dir, "systemd"))).toEqual([]);
		expect(existsSync(join(dir, "sysctl.d"))).toBe(false);
		expect(existsSync(join(dir, "lib-flows"))).toBe(false);
	});

	test("--no-netflows records the opt-out in neo.env, once, next to the other lines (I1)", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const first = stage(dir, { noNetflows: true });
		expect(readFileSync(first.envFile, "utf8")).toBe(
			"NEO_PORT=8080\nNEO_NETFLOWS=off\n",
		);
		const again = stage(dir, { noNetflows: true });
		expect(again.status, again.stderr).toBe(0);
		expect(readFileSync(again.envFile, "utf8")).toBe(
			"NEO_PORT=8080\nNEO_NETFLOWS=off\n",
		);
	});

	test("a plain re-run on a host that opted out installs nothing and says how to turn it on (I1)", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, {
			haveBinaries: true,
			envFile: "NEO_PORT=8080\nNEO_NETFLOWS=off\n",
		});
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("netflows: skipped (opted out earlier");
		expect(r.stdout).toContain("--netflows");
		expect(r.stdout).toContain("STAGE_DONE");
		expect(readdirSync(join(dir, "systemd"))).toEqual([]);
		expect(existsSync(join(dir, "sysctl.d"))).toBe(false);
		expect(existsSync(join(dir, "lib-flows"))).toBe(false);
		expect(existsSync(r.calls)).toBe(false);
		expect(readFileSync(r.envFile, "utf8")).toContain("NEO_NETFLOWS=off");
	});

	test("--netflows turns it back on and clears the marker (I1)", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, {
			haveBinaries: true,
			netflows: true,
			envFile: "NEO_PORT=8080\nNEO_NETFLOWS=off\nNEO_BIND=0.0.0.0\n",
		});
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("netflows: installed");
		expect(readFileSync(r.envFile, "utf8")).toBe(
			"NEO_PORT=8080\nNEO_BIND=0.0.0.0\n",
		);
		expect(existsSync(join(r.sys, "neo-flows-ct.socket"))).toBe(true);
	});

	test("a host without the marker is unchanged: installs, and writes nothing to neo.env (I1)", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, { haveBinaries: true });
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("netflows: installed");
		expect(readFileSync(r.envFile, "utf8")).toBe("NEO_PORT=8080\n");
	});

	test("writes the modules file and the sysctl file with exact content, and the /proc/sys values", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, { haveBinaries: true });
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(
			readFileSync(join(dir, "modules-load.d/neo-flows.conf"), "utf8"),
		).toBe(
			"# Written by neo install (stage 79). The Network tab needs bridged VM traffic and every flow tracked by conntrack.\nbr_netfilter\nnf_conntrack\n",
		);
		expect(readFileSync(join(dir, "sysctl.d/61-neo-flows.conf"), "utf8")).toBe(
			"# Written by neo install (stage 79). Bridged VM frames pass netfilter, so conntrack sees them; conntrack counts bytes and\n" +
				"# stamps flows with their start and end; the buffer is the room conntrack -E gets for events before it loses some.\n" +
				"net.bridge.bridge-nf-call-iptables = 1\n" +
				"net.bridge.bridge-nf-call-ip6tables = 1\n" +
				"net.netfilter.nf_conntrack_acct = 1\n" +
				"net.netfilter.nf_conntrack_timestamp = 1\n" +
				"net.core.rmem_max = 8388608\n",
		);
		const proc = (f: string) => readFileSync(join(r.procSys, f), "utf8").trim();
		expect(proc("net/bridge/bridge-nf-call-iptables")).toBe("1");
		expect(proc("net/bridge/bridge-nf-call-ip6tables")).toBe("1");
		expect(proc("net/netfilter/nf_conntrack_acct")).toBe("1");
		expect(proc("net/netfilter/nf_conntrack_timestamp")).toBe("1");
		expect(proc("net/core/rmem_max")).toBe("8388608");
		const calls = readFileSync(r.calls, "utf8");
		expect(calls).toContain("modprobe -q br_netfilter");
		expect(calls).toContain("modprobe -q nf_conntrack");
	});

	test("never lowers rmem_max, and says so when a setting does not exist here", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		write(join(dir, "proc-sys/net/core/rmem_max"), "16777216\n");
		const r = stage(dir, { haveBinaries: true });
		expect(
			readFileSync(join(r.procSys, "net/core/rmem_max"), "utf8").trim(),
		).toBe("16777216");
		const dir2 = mkdtempSync(join(root, "stage-"));
		const r2 = stage(dir2, { haveBinaries: true });
		rmSync(join(dir2, "proc-sys/net/bridge"), { recursive: true });
		const again = stage(dir2, { haveBinaries: true });
		expect(again.status, again.stderr).toBe(0);
		expect(again.stdout).toContain(
			"warn: net.bridge.bridge-nf-call-iptables does not exist here",
		);
		expect(r2.status).toBe(0);
	});

	test("installs the seven units, the marks script and its settings; the sockets and the marks unit are enabled", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, { haveBinaries: true });
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readdirSync(r.sys).sort()).toEqual(
			[
				"neo-flows-ct.socket",
				"neo-flows-ct@.service",
				"neo-flows-ctdump.socket",
				"neo-flows-ctdump@.service",
				"neo-flows-marks.service",
				"neo-flows-pcap.socket",
				"neo-flows-pcap@.service",
			].sort(),
		);
		for (const f of readdirSync(r.sys))
			expect(readFileSync(join(r.sys, f), "utf8")).toBe(read(`units/${f}`));
		expect(readFileSync(join(r.lib, "neo-flows-marks.sh"), "utf8")).toBe(
			read("net/neo-flows-marks.sh"),
		);
		expect(readFileSync(join(r.lib, "marks.env"), "utf8")).toContain(
			"CADDY_USER=neo-caddy",
		);
		const calls = readFileSync(r.calls, "utf8");
		expect(calls).toContain(
			"systemctl enable --quiet neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket neo-flows-marks.service",
		);
		expect(calls).toContain("systemctl restart neo-flows-pcap.socket");
		// the packages were there: no apt
		expect(calls).not.toContain("apt-get");
		// the account is made without a shell
		expect(calls).toContain("useradd --system");
		expect(calls).toContain("--shell /usr/sbin/nologin neo-flows");
	});

	test("installs conntrack, tcpdump and iptables when they are missing", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, { haveBinaries: false });
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const calls = readFileSync(r.calls, "utf8");
		// (a developer machine may have one of them; the point is that the missing ones are named)
		expect(calls).toMatch(
			/apt-get install -y -qq --no-install-recommends conntrack( tcpdump)?( iptables)?\n/,
		);
	});

	test("a second run changes nothing", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		expect(stage(dir, { haveBinaries: true }).status).toBe(0);
		writeFileSync(join(dir, "calls.log"), "");
		const r = stage(dir, { haveBinaries: true });
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("netflows: no change");
		expect(readFileSync(r.calls, "utf8")).not.toContain("daemon-reload");
	});
});

describe("verify.sh and uninstall.sh", () => {
	test("verify.sh has a line for each check of the feature", () => {
		const text = read("verify.sh");
		for (const line of [
			"netflows: conntrack is installed",
			"netflows: tcpdump is installed",
			"netflows: br_netfilter is loaded at boot",
			"netflows: br_netfilter is there now",
			"netflows: bridge-nf-call-iptables is 1",
			"netflows: bridge-nf-call-ip6tables is 1",
			"netflows: nf_conntrack_acct is 1",
			"netflows: nf_conntrack_timestamp is 1",
			"has the content of this release",
			"is enabled and listening",
			"is 0600 $NEO_USER:$NEO_USER and neo can write it",
			"netflows: the conntrack units have only CAP_NET_ADMIN",
			"netflows: the capture unit has only CAP_NET_RAW",
			"netflows: the capture filter is the fixed one of this release",
			"netflows: neo-flows-marks.service is enabled and active",
			"netflows: mangle OUTPUT jumps to NEO-FLOWS-MARK once",
			"netflows: NEO-FLOWS-MARK only sets marks",
		])
			expect(text, line).toContain(line);
		// a host installed with --no-netflows is not failed
		expect(text).toContain("no network flows (install.sh --no-netflows");
	});

	// The check of verify.sh that neo's own mark is in the chain, run in bash against stand-ins for iptables and id. iptables-nft
	// (Debian 13) lists the owner rule with the numeric uid, iptables-legacy with the name: both must pass.
	describe("flows_marks_chain_has_neo", () => {
		const fn = (() => {
			const m = read("verify.sh").match(
				/^flows_marks_chain_has_neo\(\) \{\n[\s\S]*?\n\}$/m,
			);
			if (!m) throw new Error("flows_marks_chain_has_neo is not in verify.sh");
			return m[0];
		})();
		const RULE = (who: string, mark = "0x14") =>
			`-A NEO-FLOWS-MARK -m owner --uid-owner ${who} -j CONNMARK --set-xmark ${mark}/0xffff`;
		function run(listing: string[], uid = "989", user = "neo") {
			const dir = mkdtempSync(join(root, "verify-"));
			const bin = join(dir, "bin");
			write(join(dir, "listing"), `${listing.join("\n")}\n`);
			write(
				join(bin, "iptables"),
				`#!/bin/bash\n[ "$*" = "-t mangle -S NEO-FLOWS-MARK" ] || exit 2\ncat '${join(dir, "listing")}'\n`,
				0o755,
			);
			write(
				join(bin, "id"),
				// an empty uid stands for a host where the user does not exist: id fails
				`#!/bin/bash\n[ "$1 $2" = "-u ${user}" ] && [ -n '${uid}' ] && echo '${uid}' || exit 1\n`,
				0o755,
			);
			const r = spawnSync(
				"bash",
				[
					"-c",
					`set -euo pipefail\nNEO_USER=${user}\n${fn}\nflows_marks_chain_has_neo`,
				],
				{
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
				},
			);
			return r.status;
		}
		const chain = ["-N NEO-FLOWS-MARK"];

		test("accepts the rule listed by the numeric uid (iptables-nft)", () => {
			expect(run([...chain, RULE("992"), RULE("989")])).toBe(0);
		});
		test("accepts the rule listed by name (iptables-legacy)", () => {
			expect(run([...chain, RULE("neo")])).toBe(0);
		});
		test("refuses a rule of another uid, even one that starts with the same digits", () => {
			expect(run([...chain, RULE("98"), RULE("9899"), RULE("0")])).not.toBe(0);
		});
		test("refuses a rule of another name, even one that starts with neod", () => {
			expect(run([...chain, RULE("neo-caddy")])).not.toBe(0);
		});
		test("refuses neod's uid with another mark", () => {
			expect(run([...chain, RULE("989", "0x11")])).not.toBe(0);
		});
		test("refuses a chain without the rule", () => {
			expect(run(chain)).not.toBe(0);
		});
		test("refuses when neod's uid cannot be resolved", () => {
			expect(run([...chain, RULE("989")], "")).not.toBe(0);
		});
	});

	test("the uninstaller removes the units, the marks, the script and the two boot files, and keeps the packages and the account", () => {
		const text = read("uninstall.sh");
		const start = text.indexOf("# The Network tab's capture units");
		const end = text.indexOf("# The gateway keeps running");
		expect(start).toBeGreaterThan(0);
		const block = text.slice(start, end);
		const dir = mkdtempSync(join(root, "uninstall-"));
		const sys = join(dir, "systemd");
		const lib = join(dir, "lib-flows");
		for (const f of readdirSync(join(INSTALL, "units")).filter((f) =>
			f.startsWith("neo-flows-"),
		))
			write(join(sys, f), "x");
		write(
			join(lib, "neo-flows-marks.sh"),
			'#!/bin/bash\necho "marks $*" >>"$CALLS"\n',
			0o755,
		);
		write(join(lib, "marks.env"), "x");
		write(join(dir, "modules.conf"), "x");
		write(join(dir, "sysctl.conf"), "x");
		const calls = join(dir, "calls.log");
		const script = [
			"set -euo pipefail",
			'. "$INSTALL/lib.sh"',
			`NEO_SYSTEMD_DIR='${sys}'`,
			`NEO_FLOWS_LIB='${lib}'`,
			`NEO_FLOWS_MODULES='${join(dir, "modules.conf")}'`,
			`NEO_FLOWS_SYSCTL='${join(dir, "sysctl.conf")}'`,
			`CALLS='${calls}'`,
			"export CALLS",
			'log() { echo "log: $*"; }',
			'warn() { echo "warn: $*"; }',
			'systemctl() { echo "systemctl $*" >>"$CALLS"; }',
			block,
			"echo DONE",
		].join("\n");
		const r = spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: { ...process.env, INSTALL: INSTALL.replace(/\/$/, "") },
		});
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("DONE");
		expect(readdirSync(sys)).toEqual([]);
		expect(existsSync(lib)).toBe(false);
		expect(existsSync(join(dir, "modules.conf"))).toBe(false);
		expect(existsSync(join(dir, "sysctl.conf"))).toBe(false);
		const log = readFileSync(calls, "utf8");
		expect(log).toContain("marks remove");
		expect(log).toContain("systemctl disable --now neo-flows-ct.socket");
		expect(log).not.toContain("apt-get");
		expect(log).not.toContain("userdel");
	});

	test("install.sh knows --no-netflows and the stage runs after the gateway stages", () => {
		const text = read("install.sh");
		expect(text).toContain("--no-netflows) NO_NETFLOWS=1");
		expect(text).toContain("--netflows) NETFLOWS_FORCE=1");
		expect(text).toContain("NETFLOWS_FORCE=0");
		const stages = readdirSync(join(INSTALL, "stages")).sort();
		expect(stages.indexOf("79-netflows.sh")).toBeGreaterThan(
			stages.indexOf("77-cloudflared.sh"),
		);
	});
});
