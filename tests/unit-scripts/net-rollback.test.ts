import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// install/net/rollback.sh, ifupdown branch, with fake system commands. The state directory comes from NEO_NET_STATE and
// flock, sleep and logger are fakes (macOS has no flock; logger must not reach the real syslog). The NIC comes back in the
// neo-net-ifup unit, tried twice; a bare ifup runs only after both tries, and then it is logged as a failure.

const root = fileURLToPath(new URL("../..", import.meta.url));
const netDir = join(root, "install/net");

let work: string;
let net: string;
let bin: string;
let state: string;
let backup: string;
let log: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-net-rollback-"));
	net = join(work, "net");
	bin = join(work, "bin");
	state = join(work, "state");
	backup = join(work, "backup-1700000000");
	log = join(work, "log.txt");
	mkdirSync(net);
	mkdirSync(bin);
	mkdirSync(state);
	mkdirSync(backup);
	copyFileSync(join(netDir, "rollback.sh"), join(net, "rollback.sh"));
	copyFileSync(join(netDir, "ifup-unit.sh"), join(net, "ifup-unit.sh"));
	writeFileSync(
		join(backup, "meta"),
		"STACK=ifupdown\nNIC=eth0\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\n",
	);
	writeFileSync(
		join(backup, "interfaces"),
		"auto eth0\niface eth0 inet dhcp\n",
	);
	writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
	fake("flock", "exit 0");
	fake("sleep", `echo "sleep $*" >>"${log}"`);
	fake("logger", `echo "logger $*" >>"${log}"`);
	fake("ifdown", `echo "ifdown $*" >>"${log}"`);
	fake("ifup", `echo "ifup $*" >>"${log}"\nexit "\${FAKE_IFUP_EXIT:-0}"`);
	fake("install", `echo "install $*" >>"${log}"`);
	// Reads (`ip -d -o link show dev NIC`, `ip -o link show dev NIC`) answer from FAKE_MODE and FAKE_LINK_FLAGS and are not logged;
	// the defaults are a card that is up with the mode eui64. FAKE_SET_FAILS makes the addrgenmode call fail.
	fake(
		"ip",
		`flags="\${FAKE_LINK_FLAGS:-BROADCAST,MULTICAST,UP,LOWER_UP}"\n` +
			`case "$*" in\n` +
			`"-d -o link show dev "*) echo "2: eth0: <$flags> mtu 1500 state UP addrgenmode \${FAKE_MODE:-eui64} numtxqueues 1"; exit 0;;\n` +
			`"-o link show dev "*) echo "2: eth0: <$flags> mtu 1500 state UP"; exit 0;;\n` +
			`esac\n` +
			`echo "ip $*" >>"${log}"\n` +
			`case "$*" in *addrgenmode*) [ "\${FAKE_SET_FAILS:-}" = 1 ] && exit 1;; esac\n` +
			`exit 0`,
	);
	// `start NetworkManager.service` brings the fake NetworkManager up (nmcli answers from then on), unless the test says the
	// start fails (FAKE_NM_START_FAILS) or that nothing answers afterwards (FAKE_NM_START_NO_ANSWER).
	fake(
		"systemctl",
		`echo "systemctl $*" >>"${log}"\n` +
			`if [ "$*" = "start NetworkManager.service" ]; then\n` +
			`  [ "\${FAKE_NM_START_FAILS:-}" = 1 ] && exit 1\n` +
			`  [ "\${FAKE_NM_START_NO_ANSWER:-}" = 1 ] || touch "${work}/nm-started"\n` +
			`fi\nexit 0`,
	);
	// coreutils timeout (a Mac has none): runs the command; FAKE_NM_START_HANGS is a start that runs into the limit.
	fake(
		"timeout",
		`echo "timeout $*" >>"${log}"\n` +
			`[ "\${FAKE_NM_START_HANGS:-}" = 1 ] && exit 124\nshift\nexec "$@"`,
	);
	// The first FAKE_SDRUN_FAILS calls fail; later ones succeed.
	fake(
		"systemd-run",
		`n="$(cat "${log}" 2>/dev/null | grep -c '^systemd-run')"\n` +
			`echo "systemd-run $*" >>"${log}"\n` +
			`if [ "$n" -lt "\${FAKE_SDRUN_FAILS:-0}" ]; then exit 1; fi\nexit 0`,
	);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

function rollback(args: string[], env: Record<string, string> = {}) {
	const r = spawnSync("bash", [join(net, "rollback.sh"), ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			NEO_NET_STATE: state,
			...env,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const calls = (): string[] =>
	existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
const callsStarting = (name: string) =>
	calls().filter((c) => c.startsWith(name));
// The unit's properties are pinned: dropping RemainAfterExit would let systemd kill the client when ifup exits.
const unitCall =
	/^systemd-run --quiet --unit=neo-net-ifup --property=Type=oneshot --property=RemainAfterExit=yes --property=TimeoutStartSec=60 \/usr\/sbin\/ifup eth0$/;
const installLine = () =>
	`install -m 0644 -o root -g root ${backup}/interfaces /etc/network/interfaces`;

describe("rollback.sh ifupdown, timer mode", () => {
	it("stops the bridge's unit, restores the file, takes br0 down, and brings the NIC up in the neo-net-ifup unit", () => {
		const r = rollback([backup]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("rolled back");
		expect(calls()).toEqual([
			"systemctl stop neo-net-ifup.service",
			"ifdown br0",
			installLine(),
			"systemctl stop neo-net-ifup.service",
			"systemctl reset-failed neo-net-ifup.service",
			expect.stringMatching(unitCall),
		]);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});

	it("never runs a bare ifup for the NIC when the unit works", () => {
		rollback([backup]);
		expect(calls().some((c) => c.startsWith("ifup "))).toBe(false);
	});

	it("a unit that fails once is tried again after 5 s, and that is enough: no bare ifup, no loud log", () => {
		const r = rollback([backup], { FAKE_SDRUN_FAILS: "1" });
		expect(r.status, r.err).toBe(0);
		expect(callsStarting("systemd-run")).toHaveLength(2);
		expect(calls()).toContain("sleep 5");
		expect(calls().some((c) => c.startsWith("ifup "))).toBe(false);
		expect(calls().some((c) => c.startsWith("logger "))).toBe(false);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("when both unit tries fail, the bare ifup is the last step, after both, and it is logged loudly", () => {
		const r = rollback([backup], { FAKE_SDRUN_FAILS: "2" });
		expect(r.status, r.err).toBe(0);
		const seq = calls();
		const unitTries = seq.flatMap((c, i) =>
			c.startsWith("systemd-run") ? [i] : [],
		);
		const bare = seq.indexOf("ifup eth0");
		expect(unitTries).toHaveLength(2);
		expect(bare).toBeGreaterThan(unitTries[1] ?? Number.POSITIVE_INFINITY);
		expect(seq.at(-1)).toBe("ifup eth0");
		expect(r.err).toContain("Reboot the host");
		expect(
			seq.some((c) => c.startsWith("logger ") && c.includes("-p daemon.crit")),
		).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("a step that fails halfway (the file install) leaves `rollback-failed` and `pending`", () => {
		fake("install", `echo "install $*" >>"${log}"\nexit 1`);
		const r = rollback([backup]);
		expect(r.status).not.toBe(0);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(true);
	});

	it("a finished rollback leaves no `rollback-failed`", () => {
		const r = rollback([backup]);
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(false);
	});

	it("puts back the addrgenmode when the card has another one than the saved one: ifupdown's state cleared, card down, mode, then ifup", () => {
		// bridge-utils sets `addrgenmode none` on a bridge port and the mode stays on the card after the bridge: without the old
		// mode back, the card's `inet6 auto` stanza finds no link-local address until the next reboot.
		appendFileSync(join(backup, "meta"), "NIC_ADDRGENMODE=eui64\n");
		const r = rollback([backup], { FAKE_MODE: "none" });
		expect(r.status, r.err).toBe(0);
		expect(calls()).toEqual([
			"systemctl stop neo-net-ifup.service",
			"ifdown br0",
			installLine(),
			"ifdown --force eth0",
			"ip link set dev eth0 down",
			"ip link set dev eth0 addrgenmode eui64",
			"systemctl stop neo-net-ifup.service",
			"systemctl reset-failed neo-net-ifup.service",
			expect.stringMatching(unitCall),
		]);
	});

	it("leaves the card alone when its mode is the saved one (apply.sh failed at or before `ifdown NIC`: ifupdown still lists the card, and a card taken down would stay down)", () => {
		appendFileSync(join(backup, "meta"), "NIC_ADDRGENMODE=eui64\n");
		const r = rollback([backup], { FAKE_MODE: "eui64" });
		expect(r.status, r.err).toBe(0);
		expect(calls()).toEqual([
			"systemctl stop neo-net-ifup.service",
			"ifdown br0",
			installLine(),
			"systemctl stop neo-net-ifup.service",
			"systemctl reset-failed neo-net-ifup.service",
			expect.stringMatching(unitCall),
		]);
	});

	it("puts back every mode the kernel knows, and ignores a value that is none of them (the meta file is sourced)", () => {
		for (const mode of ["none", "stable_secret", "random"]) {
			rmSync(log, { force: true });
			writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
			rmSync(join(backup, "rolled-back"), { force: true });
			appendFileSync(join(backup, "meta"), `NIC_ADDRGENMODE=${mode}\n`);
			expect(rollback([backup], { FAKE_MODE: "eui64" }).status).toBe(0);
			expect(calls()).toContain(`ip link set dev eth0 addrgenmode ${mode}`);
		}
		rmSync(log, { force: true });
		writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
		rmSync(join(backup, "rolled-back"), { force: true });
		appendFileSync(join(backup, "meta"), "NIC_ADDRGENMODE='eui64; reboot'\n");
		expect(rollback([backup], { FAKE_MODE: "none" }).status).toBe(0);
		expect(calls().filter((c) => c.includes("addrgenmode"))).toEqual([]);
	});

	it("a mode that cannot be set is said (stderr and syslog), and the rollback still finishes with the card up", () => {
		appendFileSync(join(backup, "meta"), "NIC_ADDRGENMODE=eui64\n");
		const r = rollback([backup], { FAKE_MODE: "none", FAKE_SET_FAILS: "1" });
		expect(r.status, r.err).toBe(0);
		expect(r.err).toContain("could not set addrgenmode eui64 on eth0");
		expect(
			calls().some(
				(c) => c.startsWith("logger ") && c.includes("-p daemon.warning"),
			),
		).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(calls().some((c) => unitCall.test(c))).toBe(true);
	});

	it("never leaves the card down: a card that is down after the ifup is switched up and the rollback says so", () => {
		const r = rollback([backup], { FAKE_LINK_FLAGS: "BROADCAST,MULTICAST" });
		expect(r.status, r.err).toBe(0);
		expect(r.err).toContain("eth0 is down after the rollback");
		expect(calls().at(-1)).toBe("ip link set dev eth0 up");
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("a card that is up after the ifup is not touched again (LOWER_UP is not UP)", () => {
		rollback([backup]);
		expect(calls().some((c) => c.startsWith("ip link set dev eth0 up"))).toBe(
			false,
		);
		rmSync(log, { force: true });
		writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
		rmSync(join(backup, "rolled-back"), { force: true });
		rollback([backup], { FAKE_LINK_FLAGS: "BROADCAST,MULTICAST,LOWER_UP" });
		expect(calls().at(-1)).toBe("ip link set dev eth0 up");
	});

	it("a bare ifup that fails too does not stop the rollback from finishing", () => {
		const r = rollback([backup], {
			FAKE_SDRUN_FAILS: "2",
			FAKE_IFUP_EXIT: "1",
		});
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});
});

describe("rollback.sh ifupdown, boot mode", () => {
	it("restores the file and brings nothing up: networking.service does that at boot", () => {
		const r = rollback(["--boot"]);
		expect(r.status, r.err).toBe(0);
		expect(calls()).toEqual([installLine()]);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("does not touch the card at boot (it has not been changed yet, and the unit changes files only)", () => {
		appendFileSync(join(backup, "meta"), "NIC_ADDRGENMODE=eui64\n");
		const r = rollback(["--boot"]);
		expect(r.status, r.err).toBe(0);
		expect(calls()).toEqual([installLine()]);
	});
});

describe("rollback.sh ifupdown, pending mode and the no-op cases", () => {
	it("--pending takes the backup from the marker, like the timer mode", () => {
		const r = rollback(["--pending"]);
		expect(r.status, r.err).toBe(0);
		expect(calls().some((c) => unitCall.test(c))).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("without a pending change it does nothing", () => {
		rmSync(join(state, "pending"));
		const r = rollback([backup]);
		expect(r.status).toBe(0);
		expect(r.out).toContain("no bridge change is pending");
		expect(calls()).toEqual([]);
	});

	it("an already rolled-back backup only clears the marker", () => {
		writeFileSync(join(backup, "rolled-back"), "");
		const r = rollback([backup]);
		expect(r.status).toBe(0);
		expect(calls()).toEqual([]);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});
});

// The NetworkManager branch. nmcli answers in German unless the script asked for C, and keeps a list of profiles in a file
// (`connection delete` removes a line). The profiles NetworkManager loads at start are .nmconnection files in a temp folder.
describe("rollback.sh networkmanager", () => {
	const uuid = "0a1b2c3d-1111-2222-3333-444455556666";
	let keyfiles: string;
	let sys: string;
	let profiles: string;
	const oldFile = () => join(keyfiles, "old.nmconnection");

	beforeEach(() => {
		keyfiles = join(work, "system-connections");
		sys = join(work, "sys");
		profiles = join(work, "profiles");
		mkdirSync(keyfiles);
		mkdirSync(sys);
		writeFileSync(
			join(backup, "meta"),
			`STACK=networkmanager\nNIC=eth0\nPROFILE=old\nPROFILE_UUID=${uuid}\nPROFILE_AUTOCONNECT=yes\n`,
		);
		writeFileSync(join(keyfiles, "br0.nmconnection"), "[connection]\nid=br0\n");
		writeFileSync(
			join(keyfiles, "br0-port.nmconnection"),
			"[connection]\nid=br0-port\n",
		);
		writeFileSync(
			oldFile(),
			`[connection]\nid=old\nuuid=${uuid}\nautoconnect=false\n`,
		);
		writeFileSync(profiles, "old\nbr0\nbr0-port\n");
		// The script runs on Debian (GNU sed -i); this makes the same call work with the BSD sed of a Mac.
		fake(
			"sed",
			`if /usr/bin/sed --version >/dev/null 2>&1; then exec /usr/bin/sed "$@"; fi\n` +
				`if [ "$1" = -i ]; then shift; exec /usr/bin/sed -i '' "$@"; fi\nexec /usr/bin/sed "$@"`,
		);
		mkdirSync(join(sys, "br0"));
		fake(
			"nmcli",
			`echo "nmcli $*" >>"${log}"\n` +
				`if [ -e "${work}/nm-started" ]; then FAKE_NM_DOWN=0; fi\n` +
				`if [ "\${LC_ALL:-}" = C ]; then run=running; down='not running'; else run='läuft'; down='läuft nicht'; fi\n` +
				`case "$*" in\n` +
				`"-t -g RUNNING general") if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then echo "$down"; else echo "$run"; fi ;;\n` +
				`"-t -g NAME connection show") if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then exit 8; fi; cat "${profiles}" ;;\n` +
				`"connection delete "*) if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then exit 8; fi; [ "\${FAKE_DELETE_FAILS:-}" = 1 ] || { grep -vx "\${3}" "${profiles}" >"${profiles}.new"; mv "${profiles}.new" "${profiles}"; } ;;\n` +
				`"connection modify uuid ${uuid} connection.autoconnect yes") if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then exit 8; fi ;;\n` +
				`"connection up uuid ${uuid}"|"connection reload") if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then exit 8; fi ;;\n` +
				`*) echo "nmcli-unexpected $*" >>"${log}"; exit 64 ;;\n` +
				`esac`,
		);
	});

	const nmRollback = (args: string[], env: Record<string, string> = {}) =>
		rollback(args, {
			NEO_NM_KEYFILES: keyfiles,
			NEO_NET_SYSFS: sys,
			...env,
		});
	const unexpected = () =>
		calls().filter((c) => c.startsWith("nmcli-unexpected"));
	const keyfileNames = () => readdirSync(keyfiles).sort();

	it("with NetworkManager running it deletes the two profiles through nmcli, switches the old one on, and touches no file", () => {
		const r = nmRollback([backup]);
		expect(r.status, r.err).toBe(0);
		expect(calls()).toContain("nmcli connection delete br0-port");
		expect(calls()).toContain("nmcli connection delete br0");
		expect(calls()).toContain(`nmcli connection up uuid ${uuid}`);
		expect(keyfileNames()).toContain("br0.nmconnection");
		expect(unexpected()).toEqual([]);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});

	it("reads nmcli in C: a German nmcli saying 'läuft' still counts as running", () => {
		const r = nmRollback([backup], {
			LANG: "de_DE.UTF-8",
			LC_ALL: "de_DE.UTF-8",
		});
		expect(r.status, r.err).toBe(0);
		expect(calls()).toContain("nmcli connection delete br0");
		expect(r.err).not.toContain("restoring through its files");
	});

	it("with NetworkManager not reachable it restores through the files, takes br0 out of the kernel, and says rolled back", () => {
		const r = nmRollback([backup], { FAKE_NM_DOWN: "1" });
		expect(r.status, r.err).toBe(0);
		expect(keyfileNames()).toEqual(["old.nmconnection"]);
		expect(readFileSync(oldFile(), "utf8")).not.toContain("autoconnect=false");
		expect(readFileSync(oldFile(), "utf8")).toContain(`uuid=${uuid}`);
		expect(calls()).toContain("ip link delete br0 type bridge");
		// nothing asked a NetworkManager that is not there to delete anything
		expect(calls().some((c) => c.startsWith("nmcli connection delete"))).toBe(
			false,
		);
		expect(r.err).toContain("restoring through its files");
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});

	it("with NetworkManager not reachable it starts it after the files are restored, so the network is back without a reboot", () => {
		const r = nmRollback([backup], { FAKE_NM_DOWN: "1" });
		expect(r.status, r.err).toBe(0);
		const seq = calls();
		const deleted = seq.indexOf("ip link delete br0 type bridge");
		const start = seq.indexOf("systemctl start NetworkManager.service");
		expect(deleted).toBeGreaterThanOrEqual(0);
		// br0 is gone from the kernel before NetworkManager starts, so the NIC is free for the old profile
		expect(start).toBeGreaterThan(deleted);
		// a start limit from earlier crashes must not stop the start
		expect(seq.indexOf("systemctl reset-failed NetworkManager.service")).toBe(
			start - 2,
		);
		expect(seq[start - 1]).toBe(
			"timeout 60 systemctl start NetworkManager.service",
		);
		// it says so, then reloads what it started with
		expect(r.err).toContain("starting it");
		expect(seq.indexOf("nmcli connection reload")).toBeGreaterThan(start);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("a NetworkManager that is running is not started again, and reloads the files", () => {
		const r = nmRollback([backup], { FAKE_DELETE_FAILS: "1" });
		expect(r.status, r.err).toBe(0);
		expect(calls()).not.toContain("systemctl start NetworkManager.service");
		expect(calls()).toContain("nmcli connection reload");
	});

	it("a start that fails (masked, being upgraded, no binary): exit 1, `pending` stays, nothing says rolled back, the state is told", () => {
		const r = nmRollback([backup], {
			FAKE_NM_DOWN: "1",
			FAKE_NM_START_FAILS: "1",
		});
		expect(r.status).toBe(1);
		expect(r.out).not.toContain("rolled back");
		expect(r.err).toContain("could not be started");
		expect(r.err).toContain("network is NOT up");
		expect(existsSync(join(backup, "rolled-back"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(true);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(true);
		// the files stay restored: the boot unit and the next start of NetworkManager find the old configuration
		expect(keyfileNames()).toEqual(["old.nmconnection"]);
	});

	it("a start that hangs into the time limit fails the rollback too", () => {
		const r = nmRollback([backup], {
			FAKE_NM_DOWN: "1",
			FAKE_NM_START_HANGS: "1",
		});
		expect(r.status).toBe(1);
		expect(r.err).toContain("could not be started");
		expect(existsSync(join(backup, "rolled-back"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(true);
	});

	it("a start that returns but NetworkManager never answers fails the rollback, after waiting", () => {
		const r = nmRollback([backup], {
			FAKE_NM_DOWN: "1",
			FAKE_NM_START_NO_ANSWER: "1",
		});
		expect(r.status).toBe(1);
		expect(r.err).toContain("could not be started");
		expect(callsStarting("sleep 1").length).toBeGreaterThanOrEqual(10);
		expect(existsSync(join(backup, "rolled-back"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(true);
	});

	it("a failed rollback because of the NetworkManager start can be run again and finishes once NetworkManager can start", () => {
		const first = nmRollback([backup], {
			FAKE_NM_DOWN: "1",
			FAKE_NM_START_FAILS: "1",
		});
		expect(first.status).toBe(1);
		const again = nmRollback(["--pending"], { FAKE_NM_DOWN: "1" });
		expect(again.status, again.err).toBe(0);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(false);
	});

	it("an old profile that was not autoconnecting before keeps autoconnect=false", () => {
		writeFileSync(
			join(backup, "meta"),
			`STACK=networkmanager\nNIC=eth0\nPROFILE=old\nPROFILE_UUID=${uuid}\nPROFILE_AUTOCONNECT=no\n`,
		);
		const r = nmRollback([backup], { FAKE_NM_DOWN: "1" });
		expect(r.status, r.err).toBe(0);
		expect(readFileSync(oldFile(), "utf8")).toContain("autoconnect=false");
	});

	it("when even the files cannot be restored it keeps `pending`, does not say rolled back, and exits 1", () => {
		// removing a profile file fails
		fake(
			"rm",
			'case "$*" in *.nmconnection*) exit 1 ;; esac\nexec /bin/rm "$@"',
		);
		const r = nmRollback([backup], { FAKE_NM_DOWN: "1" });
		expect(r.status).toBe(1);
		expect(r.err).toContain("stays pending");
		expect(r.out).not.toContain("rolled back");
		expect(existsSync(join(backup, "rolled-back"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(true);
		// what neo-net-confirm looks at: a rollback began and did not finish
		expect(existsSync(join(backup, "rollback-failed"))).toBe(true);
	});

	it("a failed rollback that is run again and finishes removes `rollback-failed`", () => {
		fake(
			"rm",
			`if [ -e "${work}/rm-broken" ]; then case "$*" in *.nmconnection*) exit 1 ;; esac; fi\nexec /bin/rm "$@"`,
		);
		writeFileSync(join(work, "rm-broken"), "");
		const first = nmRollback([backup], { FAKE_NM_DOWN: "1" });
		expect(first.status).toBe(1);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(true);
		rmSync(join(work, "rm-broken"));
		const again = nmRollback(["--pending"], { FAKE_NM_DOWN: "1" });
		expect(again.status, again.err).toBe(0);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(false);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});

	it("a rollback that finishes leaves no `rollback-failed`", () => {
		const r = nmRollback([backup]);
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "rollback-failed"))).toBe(false);
	});

	it("NetworkManager that answers but leaves a profile behind falls back to the files", () => {
		const r = nmRollback([backup], { FAKE_DELETE_FAILS: "1" });
		expect(r.status, r.err).toBe(0);
		expect(keyfileNames()).toEqual(["old.nmconnection"]);
		expect(calls()).toContain("ip link delete br0 type bridge");
		expect(calls()).toContain("nmcli connection reload");
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("at boot it works on the files only and never calls nmcli", () => {
		const r = nmRollback(["--boot"]);
		expect(r.status, r.err).toBe(0);
		expect(keyfileNames()).toEqual(["old.nmconnection"]);
		expect(readFileSync(oldFile(), "utf8")).not.toContain("autoconnect=false");
		expect(calls().some((c) => c.startsWith("nmcli"))).toBe(false);
		// NetworkManager starts later by itself; starting it here would race the boot order
		expect(calls().some((c) => c.includes("NetworkManager"))).toBe(false);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});
});
