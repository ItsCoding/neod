import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startChild } from "../../apps/server/src/netflows/child.js";
import type { ChildMessage } from "../../apps/server/src/netflows/ipc.js";
import {
	FLOW_MARKS,
	FLOW_PCAP_FILTER,
	FLOW_SOCKETS,
	FLOW_UNIT_COMMANDS,
} from "../../packages/shared/src/netflows.js";
import {
	container,
	ok,
	removeGateway,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Network flows on a real kernel (docs/superpowers/specs/2026-11-23-network-flows-design.md, 6): stage 79, the three capture
// units through their sockets, the owner marks, and what the units are not allowed to do. Traffic is made inside the target
// (a local web server, a local DNS server, a local TLS server): nothing leaves the machine.
//
// The stage is run the way install.sh sources it, from this checkout's install/ directory (not from the release tarball):
// the whole installer would pull Docker, libvirt and Caddy into the target for a feature that needs none of them.

const remote = `/var/tmp/neo-netflows-test-${process.pid}`;
const INSTALL = `${remote}/neo/install`;
const OUT = `${remote}/out`;
const ACCOUNTS = ["neo", "neo-caddy", "neo-cloudflared", "neo-dns"];

/** Runs the stage the way install.sh sources it. */
const stage = (noNetflows: boolean) =>
	run([
		"bash",
		"-c",
		`set -euo pipefail; HERE=${INSTALL}; RELEASE_SRC=${remote}/neo; NO_NETFLOWS=${noNetflows ? 1 : 0}; NEO_RESTART=0; . $HERE/lib.sh; . $HERE/stages/79-netflows.sh`,
	]);

const exists = (path: string) => run(["test", "-e", path]).status === 0;
const unitProp = (unit: string, prop: string) =>
	sh(`systemctl show -p ${prop} --value ${unit}`).trim();
const fileOf = (path: string) =>
	Buffer.from(
		execFileSync("docker", ["exec", container, "base64", "-w0", path], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		}),
		"base64",
	);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What the units wrote, as a stream that the child reads like a socket. */
const replay = (bytes: Buffer | undefined) =>
	Readable.from([bytes ?? Buffer.alloc(0)], { objectMode: false });
const instances = () =>
	run([
		"bash",
		"-c",
		"systemctl list-units --all --no-legend --plain 'neo-flows-*@*' | awk '{print $1}'",
	])
		.out.split("\n")
		.filter((x) => x !== "");

/** Everything the stage and the tests leave behind, so that a run starts and ends on a host without neo. */
function cleanHost() {
	sh(
		[
			"systemctl disable --now neo-flows-ct.socket neo-flows-ctdump.socket neo-flows-pcap.socket neo-flows-marks.service >/dev/null 2>&1",
			"systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service' >/dev/null 2>&1",
			"/usr/local/lib/neo/flows/neo-flows-marks.sh remove >/dev/null 2>&1",
			"rm -f /etc/systemd/system/neo-flows-*.socket /etc/systemd/system/neo-flows-*.service /etc/modules-load.d/neo-flows.conf /etc/sysctl.d/61-neo-flows.conf",
			"rm -rf /usr/local/lib/neo/flows /run/neo-flows",
			"userdel neo-flows >/dev/null 2>&1; groupdel neo-flows >/dev/null 2>&1",
			"systemctl daemon-reload",
			"pkill -f '[T]CP-LISTEN:1808' ; pkill dnsmasq; pkill -f '[s]_server -accept 18443'",
			"true",
		].join("; "),
	);
}

/** Bytes of a unit's socket as the user `neo`, for `seconds`, into a file of the target. */
const capture = (kind: "ct" | "ctdump" | "pcap", seconds: number) =>
	`(runuser -u neo -- timeout ${seconds} socat -u UNIX-CONNECT:${FLOW_SOCKETS[kind]} - > ${OUT}/${kind}.out 2> ${OUT}/${kind}.err &)`;

describe.skipIf(skipRealHost)("network flows: stage 79, units, marks", () => {
	beforeAll(() => {
		// an earlier file of the shard may have left an install: the first case here (--no-netflows) would write the opt-out into
		// its neo.env, and no later run of the stage would install anything
		removeNeo();
		removeGateway();
		cleanHost();
		for (const name of ACCOUNTS)
			sh(
				`getent passwd ${name} >/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin ${name}`,
			);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", `${remote}/neo`, OUT]);
		execFileSync("docker", [
			"cp",
			join(root, "install"),
			`${container}:${INSTALL}`,
		]);
	}, 300_000);

	afterAll(() => {
		cleanHost();
		for (const name of ["neo-flows", ...ACCOUNTS])
			run(["bash", "-c", `userdel ${name} 2>/dev/null; true`]);
		run(["bash", "-c", "getent group neo-flows && groupdel neo-flows; true"]);
		run(["rm", "-rf", remote]);
	}, 120_000);

	it("--no-netflows leaves the host as it was", () => {
		const r = stage(true);
		expect(r.status, r.err).toBe(0);
		expect(r.err + r.out).toContain("netflows: skipped");
		expect(exists("/etc/systemd/system/neo-flows-ct.socket")).toBe(false);
		expect(exists("/usr/local/lib/neo/flows")).toBe(false);
		expect(run(["getent", "passwd", "neo-flows"]).status).not.toBe(0);
	});

	it("the stage installs the account, the boot files, the units and the marks, and a second run changes nothing", () => {
		const first = stage(false);
		expect(first.status, first.err).toBe(0);
		expect(first.out + first.err).toContain("netflows: installed");
		// packages
		expect(run(["test", "-x", "/usr/sbin/conntrack"]).status).toBe(0);
		expect(run(["test", "-x", "/usr/bin/tcpdump"]).status).toBe(0);
		// the account: a system user without a shell
		expect(run(["getent", "passwd", "neo-flows"]).out).toMatch(
			/^neo-flows:x:\d+:\d+:.*:\/nonexistent:\/usr\/sbin\/nologin$/m,
		);
		// the files for the next boot
		expect(run(["cat", "/etc/modules-load.d/neo-flows.conf"]).out).toContain(
			"br_netfilter\nnf_conntrack",
		);
		const sysctl = run(["cat", "/etc/sysctl.d/61-neo-flows.conf"]).out;
		for (const line of [
			"net.bridge.bridge-nf-call-iptables = 1",
			"net.netfilter.nf_conntrack_acct = 1",
			"net.netfilter.nf_conntrack_timestamp = 1",
			"net.core.rmem_max = 8388608",
		])
			expect(sysctl).toContain(line);
		// the units are this release's, byte for byte
		for (const unit of [
			"neo-flows-ct.socket",
			"neo-flows-ctdump.socket",
			"neo-flows-pcap.socket",
			"neo-flows-ct@.service",
			"neo-flows-ctdump@.service",
			"neo-flows-pcap@.service",
			"neo-flows-marks.service",
		])
			expect(
				run(["cmp", `${INSTALL}/units/${unit}`, `/etc/systemd/system/${unit}`])
					.status,
				unit,
			).toBe(0);
		// the sockets listen, are owned by neo and nobody else can open them
		for (const kind of ["ct", "ctdump", "pcap"] as const) {
			expect(
				run(["systemctl", "is-active", `neo-flows-${kind}.socket`]).out.trim(),
			).toBe("active");
			expect(
				run(["stat", "-c", "%a %U:%G", FLOW_SOCKETS[kind]]).out.trim(),
			).toBe("600 neo:neo");
			const other = run(
				["socat", "-u", `UNIX-CONNECT:${FLOW_SOCKETS[kind]}`, "-"],
				"nobody",
				15_000,
			);
			expect(other.status, `${kind} must refuse another user`).not.toBe(0);
			expect(other.err).toMatch(/permission denied/i);
		}
		const again = stage(false);
		expect(again.status, again.err).toBe(0);
		expect(again.out + again.err).toContain("netflows: no change");
	}, 300_000);

	it("the kernel settings are live when this kernel allows them", () => {
		// the stage writes through /proc/sys; a key that does not exist here (or is read-only in a container) is said and left
		const want: [string, string][] = [
			["/proc/sys/net/netfilter/nf_conntrack_acct", "1"],
			["/proc/sys/net/netfilter/nf_conntrack_timestamp", "1"],
		];
		for (const [path, value] of want) {
			if (!exists(path)) {
				console.warn(`skipped: ${path} does not exist in this kernel`);
				continue;
			}
			expect(run(["cat", path]).out.trim(), path).toBe(value);
		}
		const bridge = "/proc/sys/net/bridge/bridge-nf-call-iptables";
		if (exists(bridge)) expect(run(["cat", bridge]).out.trim()).toBe("1");
		else
			console.warn(
				"skipped: br_netfilter is not available in this kernel (the Network tab says so on such a host)",
			);
	});

	it("the owner marks: the chain is applied twice with the same rules, only sets marks, and goes away cleanly", () => {
		const script = "/usr/local/lib/neo/flows/neo-flows-marks.sh";
		const rules = () => run(["iptables", "-t", "mangle", "-S"]).out;
		const before = rules();
		expect(run([script, "apply"]).status).toBe(0);
		expect(run([script, "apply"]).status).toBe(0);
		const after = rules();
		expect(after).toBe(before);
		expect(after.match(/-A OUTPUT -j NEO-FLOWS-MARK$/gm)).toHaveLength(1);
		const uid = run(["id", "-u", "neo"]).out.trim();
		expect(after).toContain(
			`-A NEO-FLOWS-MARK -m owner --uid-owner ${uid} -j CONNMARK --set-xmark 0x${FLOW_MARKS.neo.toString(16)}/0xffff`,
		);
		// it never decides about a packet
		expect(after).not.toMatch(/-A NEO-FLOWS-MARK.*-j (ACCEPT|DROP|REJECT)/);
		for (const line of after
			.split("\n")
			.filter((l) => l.startsWith("-A NEO-FLOWS-MARK")))
			expect(line).toMatch(/-j CONNMARK --set-xmark 0x[0-9a-f]+\/0xffff$/);
		// IPv6 follows when the kernel has it
		const v6 = run(["ip6tables", "-t", "mangle", "-S"]);
		if (v6.status === 0)
			expect(v6.out).toContain("-A OUTPUT -j NEO-FLOWS-MARK");
		else console.warn("skipped: no ip6tables mangle table in this kernel");
		expect(run([script, "remove"]).status).toBe(0);
		expect(rules()).not.toContain("NEO-FLOWS-MARK");
		expect(run([script, "apply"]).status).toBe(0);
		expect(rules()).toBe(before);
	});

	it("the marks reach the conntrack events: a connection of the neo account, and one from a service's control group", async () => {
		const script = "/usr/local/lib/neo/flows/neo-flows-marks.sh";
		const slice = "/sys/fs/cgroup/system.slice";
		const cg = `${slice}/docker.service`;
		const sliceExisted = exists(slice);
		run(["mkdir", "-p", cg]);
		const canCgroup = exists(`${cg}/cgroup.procs`);
		try {
			if (!canCgroup) {
				console.warn(
					"skipped: this container cannot create control groups, so the unit rules cannot be tried",
				);
				return;
			}
			// the script puts a rule in for every unit whose control group exists
			expect(run([script, "apply"]).status).toBe(0);
			expect(run(["iptables", "-t", "mangle", "-S"]).out).toContain(
				`-m cgroup --path "system.slice/docker.service" -j CONNMARK --set-xmark 0x${FLOW_MARKS.dockerd.toString(16)}/0xffff`,
			);
			run([
				"bash",
				"-c",
				"systemctl stop 'neo-flows-ct@*.service' 2>/dev/null; true",
			]);
			sh(capture("ct", 8));
			sh(
				"(socat TCP-LISTEN:18082,reuseaddr,fork SYSTEM:'echo hi' >/dev/null 2>&1 &)",
			);
			await sleep(1500);
			run([
				"runuser",
				"-u",
				"neo",
				"--",
				"curl",
				"-s",
				"http://127.0.0.1:18082/",
			]);
			run([
				"bash",
				"-c",
				`echo $$ > ${cg}/cgroup.procs && exec curl -s http://127.0.0.1:18082/`,
			]);
			run(["curl", "-s", "http://127.0.0.1:18082/"]);
			await sleep(1000);
			const marks = fileOf(`${OUT}/ct.out`)
				.toString("utf8")
				.split("\n")
				.filter((l) => l.includes("[NEW]") && l.includes("dport=18082"))
				.map((l) => /mark=(\d+)/.exec(l)?.[1] ?? "0");
			// decimal in the events (conntrack leaves the field out when it is 0): 20 is 0x14 (neo), 33 is 0x21 (the Docker engine)
			expect(marks.sort()).toEqual(["0", "20", "33"]);
		} finally {
			run([script, "remove"]);
			run(["rmdir", cg]);
			if (!sliceExisted) run(["rmdir", slice]);
			run([script, "apply"]);
			run([
				"bash",
				"-c",
				"pkill -f '[T]CP-LISTEN:1808'; pkill -f '[U]NIX-CONNECT:/run/neo-flows'; true",
			]);
		}
	}, 60_000);

	it("the units carry exactly the command, the capability and the sandbox of their file", () => {
		const commands: [string, string][] = [
			["neo-flows-ct@probe.service", FLOW_UNIT_COMMANDS.ct],
			["neo-flows-ctdump@probe.service", FLOW_UNIT_COMMANDS.ctdump],
			["neo-flows-pcap@probe.service", FLOW_UNIT_COMMANDS.pcap],
		];
		for (const [unit, command] of commands) {
			// systemd prints the argv without the quotes of the file
			const argv = unitProp(unit, "ExecStart");
			expect(argv, unit).toContain(command.replace(/'/g, ""));
			expect(unitProp(unit, "User"), unit).toBe("neo-flows");
			expect(unitProp(unit, "NoNewPrivileges"), unit).toBe("yes");
			expect(unitProp(unit, "ProtectSystem"), unit).toBe("strict");
			expect(unitProp(unit, "ProtectHome"), unit).toBe("yes");
			expect(unitProp(unit, "PrivateTmp"), unit).toBe("yes");
			expect(unitProp(unit, "PrivateDevices"), unit).toBe("yes");
			expect(unitProp(unit, "Restart"), unit).toBe("no");
		}
		// one capability each, and no other
		for (const [unit, cap] of [
			["neo-flows-ct@probe.service", "cap_net_admin"],
			["neo-flows-ctdump@probe.service", "cap_net_admin"],
			["neo-flows-pcap@probe.service", "cap_net_raw"],
		] as const) {
			expect(unitProp(unit, "CapabilityBoundingSet"), unit).toBe(cap);
			expect(unitProp(unit, "AmbientCapabilities"), unit).toBe(cap);
		}
		// the filter is in the file: the text of the shared constant is what the unit runs
		expect(unitProp("neo-flows-pcap@probe.service", "ExecStart")).toContain(
			FLOW_PCAP_FILTER,
		);
		// nothing neo sends can change a command: the units take no instance argument into ExecStart
		for (const unit of ["ct", "ctdump", "pcap"])
			expect(
				readFileSync(
					join(root, `install/units/neo-flows-${unit}@.service`),
					"utf8",
				),
			).not.toMatch(/ExecStart=.*%[iIjJnNpPuUhHsSt]/);
	});

	describe("through the sockets, as neo", () => {
		const data: Record<string, Buffer> = {};
		const running: Record<string, { pid: string; status: string }> = {};

		beforeAll(async () => {
			run(["mkdir", "-p", OUT]);
			// instances of the tests before wait for their next event: start from none
			run(["bash", "-c", "pkill -f '[U]NIX-CONNECT:/run/neo-flows'; true"]);
			run([
				"bash",
				"-c",
				"systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service'; true",
			]);
			// both streams open first; the units start when neo connects
			sh(`${capture("ct", 14)}; ${capture("pcap", 14)}`);
			await sleep(2000);
			expect(instances().length, instances().join()).toBe(2);
			// what the running processes are allowed
			for (const comm of ["conntrack", "tcpdump"]) {
				const pid = run(["pgrep", "-u", "neo-flows", "-x", comm]).out.trim();
				expect(pid, `${comm} runs as neo-flows`).toMatch(/^\d+$/);
				running[comm] = {
					pid,
					status: run(["cat", `/proc/${pid}/status`]).out,
				};
			}
			// a web server, a DNS server and a TLS server, all on this host
			sh(
				`(socat TCP-LISTEN:18080,reuseaddr,fork SYSTEM:'echo HTTP/1.0 200 OK; echo; echo hello' >/dev/null 2>&1 &)`,
			);
			sh(
				`(dnsmasq --keep-in-foreground --port=53 --listen-address=127.0.0.53 --bind-interfaces --no-resolv --no-hosts --address=/example.test/10.9.8.7 --pid-file=${OUT}/dnsmasq.pid >${OUT}/dnsmasq.log 2>&1 &)`,
			);
			sh(
				`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=x -keyout ${OUT}/k.pem -out ${OUT}/c.pem -days 1 2>/dev/null`,
			);
			sh(
				`(openssl s_server -accept 18443 -cert ${OUT}/c.pem -key ${OUT}/k.pem -www >${OUT}/s_server.log 2>&1 &)`,
			);
			await sleep(1500);
			expect(run(["curl", "-s", "http://127.0.0.1:18080/"]).out).toContain(
				"hello",
			);
			// a finished TCP connection stays in TIME_WAIT for two minutes and only then is DESTROYed; deleting the entry
			// now gives the DESTROY event (with its byte counters) that the table would send later
			sh("conntrack -D -p tcp --dport 18080 >/dev/null 2>&1; true");
			// the DNS query of `getent hosts` as bytes: txid 0x1234, example.test, type A, class IN
			const answer = sh(
				"printf '\\x12\\x34\\x01\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x07example\\x04test\\x00\\x00\\x01\\x00\\x01' | socat -T2 - UDP:127.0.0.53:53 | od -An -tx1",
			);
			expect(answer).toContain("0a 09 08 07");
			expect(
				run([
					"bash",
					"-c",
					`echo | openssl s_client -connect 127.0.0.1:18443 -servername example.org >${OUT}/s_client.log 2>&1`,
				]).status,
			).toBe(0);
			// the instance's view of the file system, while it runs
			for (const comm of ["conntrack", "tcpdump"]) {
				const pid = running[comm]?.pid ?? "0";
				for (const path of ["/etc", "/usr", "/opt", "/var/lib"]) {
					const w = run([
						"nsenter",
						"-t",
						pid,
						"-m",
						"--",
						"touch",
						`${path}/neo-flows-probe`,
					]);
					expect(w.status, `${comm} must not write to ${path}`).not.toBe(0);
					expect(w.err).toMatch(/read-only/i);
				}
				// /var/tmp is the unit's own (PrivateTmp): a file written there is not on the host
				run([
					"nsenter",
					"-t",
					pid,
					"-m",
					"--",
					"touch",
					`/var/tmp/neo-flows-private-${comm}`,
				]);
				expect(
					exists(`/var/tmp/neo-flows-private-${comm}`),
					`${comm} has a private /var/tmp`,
				).toBe(false);
				const shadow = run([
					"nsenter",
					"-t",
					pid,
					"-m",
					"--",
					"setpriv",
					"--reuid=neo-flows",
					"--regid=neo-flows",
					"--clear-groups",
					"cat",
					"/etc/shadow",
				]);
				expect(shadow.status, `${comm} must not read /etc/shadow`).not.toBe(0);
				expect(shadow.out).toBe("");
				const home = run([
					"nsenter",
					"-t",
					pid,
					"-m",
					"--",
					"ls",
					"-A",
					"/root",
				]);
				expect(home.out.trim(), `${comm} sees no home directory`).toBe("");
			}
			// the capture ends by itself after its seconds; the dump is read at the end, like neo does
			await sleep(11_000);
			sh(`${capture("ctdump", 8)}`);
			await sleep(2500);
			for (const kind of ["ct", "ctdump", "pcap"] as const)
				data[kind] = fileOf(`${OUT}/${kind}.out`);
			sh(
				"pkill dnsmasq; pkill -f '[s]_server -accept 18443'; pkill -f '[T]CP-LISTEN:1808'; true",
			);
		}, 120_000);

		it("conntrack events: the connection of curl is NEW and DESTROY, with bytes in both directions", async () => {
			const text = data.ct?.toString("utf8") ?? "";
			expect(text).toMatch(/\[NEW\].*dport=18080/);
			expect(text).toMatch(
				/\[DESTROY\].*dport=18080.* bytes=[1-9]\d* .*bytes=[1-9]\d* /,
			);
			// the same bytes through the child of neo: one aggregated row with both counters
			const run1 = await throughChild();
			const row = run1.agg.find((r) => r.dport === 18080);
			expect(row, JSON.stringify(run1.agg.slice(0, 3))).toBeTruthy();
			expect(row?.bytesOrig).toBeGreaterThan(0);
			expect(row?.bytesReply).toBeGreaterThan(0);
			expect(row?.src).toBe("127.0.0.1");
			expect(
				[
					...new Set(
						run1.ticks.filter((t) => t.dport === 18080).map((t) => t.event),
					),
				].sort(),
				text
					.split("\n")
					.filter((l) => l.includes("dport=18080"))
					.join("\n"),
			).toEqual(["DESTROY", "NEW"]);
		}, 60_000);

		it("a DNS answer that matches the query gives a name; the ClientHello gives the SNI", async () => {
			const r = await throughChild();
			const dns = r.names.find((n) => n.source === "dns");
			expect(dns, JSON.stringify(r.names)).toMatchObject({
				ip: "10.9.8.7",
				name: "example.test",
				queriedBy: "127.0.0.1",
			});
			expect(r.names.find((n) => n.source === "tls")).toMatchObject({
				ip: "127.0.0.1",
				name: "example.org",
			});
			expect(r.counters.parseErrors).toBe(0);
		}, 60_000);

		it("the dump lists the table, so a long flow can be counted from it", () => {
			const text = data.ctdump?.toString("utf8") ?? "";
			expect(text).toMatch(/\btcp\b|\budp\b/);
			expect(text).toMatch(/src=\d+\.\d+\.\d+\.\d+ dst=/);
		});

		it("the processes hold one capability, no new privileges and a syscall filter", () => {
			const cap = (s: string, key: string) =>
				new RegExp(`^${key}:\\s*([0-9a-f]+)`, "m").exec(s)?.[1] ?? "";
			const ct = running.conntrack?.status ?? "";
			const pcap = running.tcpdump?.status ?? "";
			// CAP_NET_ADMIN is bit 12, CAP_NET_RAW bit 13
			for (const key of ["CapEff", "CapPrm", "CapBnd", "CapAmb"])
				expect(BigInt(`0x${cap(ct, key)}`), `conntrack ${key}`).toBe(1n << 12n);
			for (const key of ["CapEff", "CapPrm", "CapBnd", "CapAmb"])
				expect(BigInt(`0x${cap(pcap, key)}`), `tcpdump ${key}`).toBe(1n << 13n);
			for (const status of [ct, pcap]) {
				expect(status).toMatch(/^NoNewPrivs:\s*1$/m);
				expect(status).toMatch(/^Seccomp:\s*2$/m);
				expect(status).toMatch(/^Uid:\s*(\d+)\s+\1\s+\1\s+\1$/m);
			}
			expect(ct).not.toMatch(/^Uid:\s*0\b/m);
		});

		it("the capture filter passes what it should and nothing else: no packet of the web or the TLS payload", () => {
			// the pcap holds DNS (53), the ClientHello (18443), nothing from port 18080
			const bytes = data.pcap ?? Buffer.alloc(0);
			expect(bytes.length).toBeGreaterThan(24);
			expect(bytes.readUInt32LE(0)).toBe(0xa1b2c3d4);
			expect(bytes.includes(Buffer.from("example"))).toBe(true);
			expect(bytes.includes(Buffer.from("hello"))).toBe(false);
			expect(bytes.includes(Buffer.from("HTTP/1.0"))).toBe(false);
		});

		function throughChild() {
			// the captured bytes go through the same child as on a real host, on a source that replays them
			return new Promise<{
				agg: Extract<ChildMessage, { t: "agg" }>["rows"];
				names: Extract<ChildMessage, { t: "name" }>[];
				ticks: Extract<ChildMessage, { t: "tick" }>["item"][];
				counters: Extract<ChildMessage, { t: "counters" }>;
			}>((resolve) => {
				const got: ChildMessage[] = [];
				const child = startChild({
					source: {
						connect: (kind) => replay(kind === "ct" ? data.ct : data.pcap),
						dump: async () => replay(data.ctdump),
					},
					send: (m) => {
						got.push(m);
						return true;
					},
					windowMs: 300,
					reconnect: { minMs: 60_000, maxMs: 60_000 },
				});
				setTimeout(() => {
					child.stop();
					const counters = got.flatMap((m) => (m.t === "counters" ? [m] : []));
					resolve({
						agg: got.flatMap((m) => (m.t === "agg" ? m.rows : [])),
						names: got.flatMap((m) => (m.t === "name" ? [m] : [])),
						ticks: got.flatMap((m) => (m.t === "tick" ? [m.item] : [])),
						counters: counters.at(-1) ?? {
							t: "counters",
							parseErrors: 0,
							dropped: 0,
							unmatchedDns: 0,
							tlsTruncated: 0,
							ctLines: 0,
							packets: 0,
						},
					});
				}, 2500);
			});
		}
	});

	describe("closing the socket, and a burst", () => {
		it("a client that leaves does not keep its instance past the next event", async () => {
			// instances of the tests before wait for their next event (see below): start from none
			run(["bash", "-c", "pkill -f '[U]NIX-CONNECT:/run/neo-flows' ; true"]);
			run([
				"bash",
				"-c",
				"systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service'; true",
			]);
			await sleep(500);
			expect(instances()).toEqual([]);
			sh(`${capture("ct", 2)}; ${capture("pcap", 2)}`);
			await sleep(1000);
			expect(instances().length).toBe(2);
			// the client is gone after two seconds; an event and a matching packet make the units notice (their next write fails)
			await sleep(2000);
			sh(
				"(socat TCP-LISTEN:18081,reuseaddr SYSTEM:'echo x' >/dev/null 2>&1 &)",
			);
			await sleep(300);
			run(["curl", "-s", "--max-time", "3", "http://127.0.0.1:18081/"]);
			sh(
				"printf '\\x12\\x35\\x01\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x01x\\x04test\\x00\\x00\\x01\\x00\\x01' | socat -T1 - UDP:127.0.0.53:53; true",
			);
			let left = instances();
			for (let i = 0; i < 20 && left.length > 0; i++) {
				await sleep(250);
				left = instances();
			}
			// a pcap instance with no DNS server to answer still saw the query go out
			expect(left, "instances that outlived their client").toEqual([]);
		}, 60_000);

		it("5,000 short connections: nothing is stuck, no unit failed, and a loss is reported when the kernel drops events", async () => {
			run([
				"bash",
				"-c",
				"systemctl stop 'neo-flows-ct@*.service' 'neo-flows-ctdump@*.service' 'neo-flows-pcap@*.service'; true",
			]);
			sh(`${capture("ct", 40)}`);
			await sleep(1500);
			const t0 = cpuOf("conntrack");
			sh(
				"for i in $(seq 1 5000); do : > /dev/tcp/127.0.0.1/9 2>/dev/null; done; true",
			);
			await sleep(3000);
			const cpuMs = cpuOf("conntrack") - t0;
			const text = fileOf(`${OUT}/ct.out`).toString("utf8");
			const newLines = text.match(/\[NEW\].*dport=9 /g)?.length ?? 0;
			const lost = /ENOBUFS|losing events/i.test(
				text + fileOf(`${OUT}/ct.err`).toString("utf8"),
			);
			console.info(
				`burst: ${newLines} NEW events of 5000, ENOBUFS warning: ${lost}, conntrack CPU ${cpuMs} ms`,
			);
			// either every connection was seen, or the kernel said it dropped events (and neo's child turns that into a lossy window)
			expect(
				newLines === 5000 || lost,
				`${newLines} NEW lines, no warning`,
			).toBe(true);
			// the same lines through the child of neo: what it costs to parse them, and what it reports
			const got: ChildMessage[] = [];
			const cpu0 = process.cpuUsage();
			const child = startChild({
				source: {
					connect: () => replay(Buffer.from(text)),
					dump: async () => replay(Buffer.alloc(0)),
				},
				send: (m) => {
					got.push(m);
					return true;
				},
				windowMs: 300,
				reconnect: { minMs: 60_000, maxMs: 60_000 },
			});
			await sleep(2000);
			child.stop();
			const cpu = process.cpuUsage(cpu0);
			const flows = got
				.flatMap((m) => (m.t === "agg" ? m.rows : []))
				.filter((r) => r.dport === 9)
				.reduce((n, r) => n + r.flows, 0);
			console.info(
				`child: ${Math.round((cpu.user + cpu.system) / 1000)} ms of CPU for ${text.split("\n").length} lines (includes the 2 s wait of the timers), ${flows} flows counted`,
			);
			expect(flows).toBeGreaterThan(0);
			// a loss in the kernel becomes a lossy window
			if (lost)
				expect(
					got.some((m) => m.t === "lossy" || (m.t === "agg" && m.lossy)),
				).toBe(true);
			run(["bash", "-c", "pkill -f '[U]NIX-CONNECT:/run/neo-flows' ; true"]);
			sh(`${capture("ctdump", 20)}`);
			await sleep(2500);
			const dump = fileOf(`${OUT}/ctdump.out`).toString("utf8");
			expect(dump).toMatch(/src=/);
			// the events after the client left end the instances; nothing failed
			run(["curl", "-s", "--max-time", "1", "http://127.0.0.1:9/"]);
			let left = instances();
			for (let i = 0; i < 20 && left.length > 0; i++) {
				await sleep(250);
				left = instances();
			}
			expect(left).toEqual([]);
			expect(
				run([
					"systemctl",
					"list-units",
					"--failed",
					"--no-legend",
					"neo-flows*",
				]).out.trim(),
			).toBe("");
		}, 120_000);
	});

	it("uninstall takes the units, the chain and the boot files away and leaves the account", () => {
		const r = run(
			["bash", `${INSTALL}/uninstall.sh`, "--purge-data", "--yes"],
			undefined,
			300_000,
		);
		expect(r.status, r.err).toBe(0);
		expect(exists("/etc/systemd/system/neo-flows-ct.socket")).toBe(false);
		expect(exists("/etc/systemd/system/neo-flows-ct@.service")).toBe(false);
		expect(exists("/usr/local/lib/neo/flows")).toBe(false);
		expect(exists("/etc/sysctl.d/61-neo-flows.conf")).toBe(false);
		expect(exists("/etc/modules-load.d/neo-flows.conf")).toBe(false);
		expect(run(["iptables", "-t", "mangle", "-S"]).out).not.toContain(
			"NEO-FLOWS-MARK",
		);
		expect(run(["getent", "passwd", "neo-flows"]).status).toBe(0);
	}, 300_000);
});

/** CPU time of the first process with this name, in ms. */
function cpuOf(comm: string): number {
	const pid = run(["pgrep", "-x", comm]).out.trim().split("\n")[0];
	if (!pid) return 0;
	const stat =
		run(["cat", `/proc/${pid}/stat`])
			.out.split(") ")[1]
			?.split(" ") ?? [];
	// fields 14 and 15 of the line are utime and stime (this slice starts at field 3), in clock ticks of 10 ms
	return (Number(stat[11] ?? 0) + Number(stat[12] ?? 0)) * 10;
}
