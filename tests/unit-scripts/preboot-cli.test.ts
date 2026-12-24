import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { EncryptionStatus } from "../../packages/shared/src/preboot.js";
import { TEST_BASH } from "./test-bash.js";

// install/preboot/neo-preboot and post-update/neo-preboot-check, run for real against a fake root (NEO_CONV_ROOT) with command stand-ins
// (tests/unit-scripts/bin/preboot/stub).

const REPO = process.cwd();
const CLI = join(REPO, "install/preboot/neo-preboot");
const POST_UPDATE = join(REPO, "install/preboot/post-update/neo-preboot-check");
const KERNEL_HOOK = join(
	REPO,
	"install/preboot/post-kernel/zzz-neo-preboot-pin",
);
const STUB = join(REPO, "tests/unit-scripts/bin/preboot/stub");
const UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample user@neo-host";
const PREFIX =
	'command="/neo-preboot/ssh-menu",no-port-forwarding,no-agent-forwarding,no-X11-forwarding';

const COMMANDS = [
	"uname",
	"id",
	"hostname",
	"getent",
	"ip",
	"ssh-keygen",
	"lsinitramfs",
	"update-initramfs",
	"update-grub",
	"grub-set-default",
	"grub-editenv",
	"systemctl",
	"sync",
	"chown",
	"cryptsetup",
	"tailscale",
	"tailscaled",
	"sleep",
	"install",
	"dpkg-query",
	"apt-get",
	"flock",
];

class Host {
	readonly dir = mkdtempSync(join(tmpdir(), "neo-pb-cli-"));
	readonly root = join(this.dir, "root");
	readonly state = join(this.dir, "state");
	readonly bin = join(this.dir, "bin");

	constructor(opts: { nmcli?: boolean } = { nmcli: true }) {
		for (const d of [this.root, join(this.state, "fx"), this.bin])
			mkdirSync(d, { recursive: true });
		for (const c of [...COMMANDS, ...(opts.nmcli === false ? [] : ["nmcli"])])
			symlinkSync(STUB, join(this.bin, c));
		writeFileSync(join(this.state, "calls"), "");
		this.put("etc/neo/neo.env", "NEO_LOGIN_USER=user\n");
		this.put("home/user/.ssh/authorized_keys", `${ED}\n`);
		this.put("etc/neo/unlock-tls/cert.pem", "cert\n");
		this.put("etc/neo/unlock-tls/key.pem", "key\n", 0o600);
		this.fx(
			"ip-route",
			"default via 192.168.1.1 dev enp0s2 proto dhcp src 192.168.1.2 metric 100\n",
		);
	}

	path(p: string): string {
		return join(this.root, p);
	}
	put(p: string, text: string, mode = 0o644): void {
		const f = this.path(p);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		chmodSync(f, mode);
	}
	read(p: string): string {
		return readFileSync(this.path(p), "utf8");
	}
	exists(p: string): boolean {
		return existsSync(this.path(p));
	}
	fx(name: string, text: string): void {
		writeFileSync(join(this.state, "fx", name), text);
	}
	calls(): string[] {
		return readFileSync(join(this.state, "calls"), "utf8")
			.split("\n")
			.map((l) => l.trimEnd())
			.filter(Boolean);
	}
	env(extra: Record<string, string> = {}): Record<string, string> {
		return {
			PATH: `${this.bin}:/usr/bin:/bin`,
			NEO_CONV_TESTING: "1",
			NEO_CONV_ROOT: this.root,
			NEO_CONV_NOW: "1766300000",
			NEO_CONV_POLL_SECONDS: "1",
			STUB_STATE: this.state,
			...extra,
		};
	}
	run(args: string[], extra: Record<string, string> = {}, script = CLI) {
		const r = spawnSync(TEST_BASH, [script, ...args], {
			env: this.env(extra),
			encoding: "utf8",
		});
		return { status: r.status, stdout: r.stdout, stderr: r.stderr };
	}
	/** Beside another one: the exit status. */
	start(args: string[]): Promise<number | null> {
		return new Promise((resolve) => {
			spawn(TEST_BASH, [CLI, ...args], {
				env: this.env(),
				stdio: "ignore",
			}).on("close", resolve);
		});
	}
	cleanup(): void {
		rmSync(this.dir, { recursive: true, force: true });
	}
}

let h: Host;
afterEach(() => h?.cleanup());

// ---------------------------------------------------------------- prepare

describe("prepare: the network", () => {
	const prepare = (extra: string[] = []) =>
		h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0", ...extra]);

	test("NetworkManager with a static address: net.env and the IP= line", () => {
		h = new Host();
		h.fx("nmcli-conn", "neo-lan\n");
		h.fx("nmcli-method", "manual\n");
		h.fx("nmcli-addr", "192.168.1.2/24\n");
		h.fx("nmcli-gw", "192.168.1.1\n");
		h.fx("nmcli-dns", "192.168.1.1\n");
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/net.env")).toBe(
			"IFACE=enp0s2\nMODE=static\nADDR=192.168.1.2\nPREFIX=24\nGW=192.168.1.1\nDNS=192.168.1.1\n",
		);
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=192.168.1.2::192.168.1.1:255.255.255.0::enp0s2:off:192.168.1.1\n",
		);
		expect(statSync(h.path("etc/neo/preboot/net.env")).mode & 0o777).toBe(
			0o600,
		);
	});

	test("NetworkManager with DHCP", () => {
		h = new Host();
		h.fx("nmcli-conn", "neo-lan\n");
		h.fx("nmcli-method", "auto\n");
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/net.env")).toBe("IFACE=enp0s2\nMODE=dhcp\n");
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=:::::enp0s2:dhcp\n",
		);
	});

	// under pipefail a `grep -q` that stops at its first match fails the pipeline once the writer is still writing: the host read as dhcp
	test("ifupdown with a long static stanza is still static", () => {
		h = new Host({ nmcli: false });
		h.put(
			"etc/network/interfaces",
			`iface enp0s2 inet static\n    address 192.168.1.20/24\n    gateway 192.168.1.1\n${"    up true\n".repeat(20_000)}`,
		);
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/net.env")).toContain("MODE=static");
	});

	test("ifupdown with a static stanza and a netmask", () => {
		h = new Host({ nmcli: false });
		h.put(
			"etc/network/interfaces",
			"auto lo\niface lo inet loopback\n\nauto enp0s2\niface enp0s2 inet static\n    address 192.168.1.20\n    netmask 255.255.255.128\n    gateway 192.168.1.1\n    dns-nameservers 192.168.1.1\n",
		);
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/net.env")).toBe(
			"IFACE=enp0s2\nMODE=static\nADDR=192.168.1.20\nPREFIX=25\nGW=192.168.1.1\nDNS=192.168.1.1\n",
		);
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=192.168.1.20::192.168.1.1:255.255.255.128::enp0s2:off:192.168.1.1\n",
		);
	});

	test("ifupdown with a prefix address, and a stanza that is DHCP", () => {
		h = new Host({ nmcli: false });
		h.put(
			"etc/network/interfaces",
			"iface enp0s2 inet static\n  address 192.168.1.20/24\n  gateway 192.168.1.1\n",
		);
		expect(prepare().status).toBe(0);
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=192.168.1.20::192.168.1.1:255.255.255.0::enp0s2:off\n",
		);
		h.put("etc/network/interfaces", "iface enp0s2 inet dhcp\n");
		expect(prepare().status).toBe(0);
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=:::::enp0s2:dhcp\n",
		);
	});

	test("a bridge on the default route: the unlock environment brings up its physical port", () => {
		h = new Host();
		h.fx(
			"ip-route",
			"default via 192.168.1.1 dev br0 proto dhcp src 192.168.1.2 metric 100\n",
		);
		mkdirSync(h.path("sys/class/net/br0/bridge"), { recursive: true });
		mkdirSync(h.path("sys/class/net/br0/brif/enp3s0"), { recursive: true });
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/net.env")).toContain("IFACE=enp3s0\n");
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot-ip.conf")).toBe(
			"IP=:::::enp3s0:dhcp\n",
		);
	});

	test("no default route is refused", () => {
		h = new Host();
		h.fx("ip-route", "");
		const r = prepare();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no default route");
		expect(h.exists("etc/neo/preboot/net.env")).toBe(false);
	});
});

describe("prepare: the ssh keys", () => {
	const prepare = () =>
		h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0"]);
	const keys = () => h.read("etc/neo/preboot/authorized_keys");

	test("each key is forced into the unlock menu, 0600, and options of the original line are dropped", () => {
		h = new Host();
		h.put(
			"home/user/.ssh/authorized_keys",
			`${ED}\nfrom="10.0.0.1",command="/bin/sh" ecdsa-sha2-nistp256 AAAAecdsaexample second\nssh-rsa AAAARSA3072example big-rsa\n`,
		);
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(keys().split("\n").filter(Boolean)).toEqual([
			`${PREFIX} ${ED}`,
			`${PREFIX} ecdsa-sha2-nistp256 AAAAecdsaexample second`,
			`${PREFIX} ssh-rsa AAAARSA3072example big-rsa`,
		]);
		expect(keys()).not.toContain("/bin/sh");
		expect(keys()).not.toContain('from="10.0.0.1"');
		expect(
			statSync(h.path("etc/neo/preboot/authorized_keys")).mode & 0o777,
		).toBe(0o600);
		expect(statSync(h.path("etc/neo/preboot")).mode & 0o777).toBe(0o700);
	});

	test("an RSA key of 2048 bits is skipped with a note, neo's own key is left out", () => {
		h = new Host();
		h.put(
			"home/user/.ssh/authorized_keys",
			`ssh-rsa AAAARSA2048example small-rsa\n${ED}\nssh-ed25519 AAAAneoown neo-terminal\n`,
		);
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("skipped an RSA key of 2048 bits");
		expect(keys()).toContain(ED);
		expect(keys()).not.toContain("RSA2048");
		expect(keys()).not.toContain("neo-terminal");
	});

	test("with no usable key it is refused and writes no key file", () => {
		h = new Host();
		h.put(
			"home/user/.ssh/authorized_keys",
			"ssh-rsa AAAARSA2048example small-rsa\nssh-ed25519 AAAAneoown neo-terminal\n# a comment\n",
		);
		const r = prepare();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no usable key");
		expect(h.exists("etc/neo/preboot/authorized_keys")).toBe(false);
	});

	test("a login without any key file is refused", () => {
		h = new Host();
		h.run([], {});
		rmSync(h.path("home/user/.ssh/authorized_keys"));
		const r = prepare();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("authorized_keys");
	});

	test("a bad login name is refused", () => {
		h = new Host();
		const r = h.run(["prepare", "--tailscale", "off", "--login", "../etc"]);
		expect(r.status).toBe(1);
	});
});

describe("prepare: the certificate and the rest", () => {
	test("touches the marker, restarts neo once, and waits for the certificate", () => {
		h = new Host();
		rmSync(h.path("etc/neo/unlock-tls/cert.pem"));
		const r = h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0"]);
		expect(r.status).toBe(1);
		expect(h.exists("etc/neo/unlock-cert.prepare")).toBe(true);
		expect(h.calls()).toContain("systemctl restart neo.service");
		expect(r.stderr).toContain("no certificate copy");
	});

	test("with the certificate in place it ends well and says that nothing was written to /boot", () => {
		h = new Host();
		const r = h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("Nothing was written to /boot");
		expect(h.exists("boot")).toBe(false);
		expect(h.calls().some((c) => c.startsWith("update-initramfs"))).toBe(false);
		expect(h.calls().some((c) => c.startsWith("tailscale"))).toBe(false);
	});

	test("--check lists what is missing and changes nothing", () => {
		h = new Host();
		const r = h.run(["prepare", "--tailscale", "off", "--check"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no ssh keys");
		expect(r.stderr).toContain("no net.env");
		expect(h.exists("etc/neo/preboot")).toBe(false);
		h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0"]);
		expect(h.run(["prepare", "--tailscale", "off", "--check"]).status).toBe(0);
	});
});

describe("prepare: the choice of the Tailscale mode is kept (QEMU E1)", () => {
	test("--tailscale off is not undone by a later `prepare --check` on a host that runs tailscaled (move.sh check asks without the option)", () => {
		h = new Host();
		// a host whose tailscaled has a state file, logged in or not
		h.put("var/lib/tailscale/tailscaled.state", "state\n", 0o600);
		const first = h.run([
			"prepare",
			"--tailscale",
			"off",
			"--wait-minutes",
			"0",
		]);
		expect(first.status, first.stderr).toBe(0);
		const check = h.run(["prepare", "--check"]);
		expect(check.status, check.stderr).toBe(0);
		expect(check.stderr).not.toContain("no Tailscale state");
		expect(h.read("etc/neo/preboot/tailscale-mode").trim()).toBe("off");
	});

	test("without a choice, a host with a tailscaled state still means host mode", () => {
		h = new Host();
		h.put("var/lib/tailscale/tailscaled.state", "state\n", 0o600);
		h.run(["prepare", "--tailscale", "off", "--wait-minutes", "0"]);
		rmSync(h.path("etc/neo/preboot/tailscale-mode"));
		const check = h.run(["prepare", "--check"]);
		expect(check.status).toBe(1);
		expect(check.stderr).toContain("no Tailscale state of the unlock node");
	});
});

describe("prepare: the unlock node of Tailscale", () => {
	const AUTHKEY = "tskey-auth-EXAMPLEsecret-notarealkey";

	test("host mode without a key file or a state is refused", () => {
		h = new Host();
		const r = h.run(["prepare", "--tailscale", "host", "--wait-minutes", "0"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("--ts-authkey-file");
		expect(h.calls().some((c) => c.startsWith("tailscale "))).toBe(false);
	});

	test("makes a separate node: the key is read from the file by tailscale, never on a command line, netfilter off, daemon stopped, state 0600", () => {
		h = new Host();
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const r = h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const daemon = calls.find((c) => c.startsWith("tailscaled "));
		// written under a temporary name: the real one only after the tag was seen
		expect(daemon).toContain(
			`--state=${h.path("etc/neo/preboot/ts-unlock/tailscaled.state.new")}`,
		);
		expect(daemon).toContain("TS_NO_LOGS_NO_SUPPORT=true");
		expect(daemon).toContain("--tun=userspace-networking");
		const up = calls.find(
			(c) => c.startsWith("tailscale ") && c.includes(" up "),
		);
		expect(up).toContain(`--auth-key=file:${keyfile}`);
		expect(up).toContain("--hostname=neo-host-unlock");
		expect(
			calls.some(
				(c) =>
					c.startsWith("tailscale ") && c.includes("set --netfilter-mode=off"),
			),
		).toBe(true);
		expect(calls.join("\n")).not.toContain(AUTHKEY);
		expect(r.stdout + r.stderr).not.toContain(AUTHKEY);
		expect(
			statSync(h.path("etc/neo/preboot/ts-unlock/tailscaled.state")).mode &
				0o777,
		).toBe(0o600);
		expect(statSync(h.path("etc/neo/preboot/ts-unlock")).mode & 0o777).toBe(
			0o700,
		);
		// the host's own node is not touched: no call names its socket or state
		expect(calls.join("\n")).not.toContain("/var/lib/tailscale");
	});

	test("a node that did not join leaves no state and fails", () => {
		h = new Host();
		h.fx("ts-no-state", "");
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const r = h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not write its state");
		expect(r.stdout + r.stderr).not.toContain(AUTHKEY);
	});

	// review I3: tailscaled writes its state when it starts, so a failed `up` left a file that looked like a node that joined
	test("a `tailscale up` that fails leaves nothing behind, and the next run without a key does not call it ready", () => {
		h = new Host();
		h.fx("ts-up-fails", "");
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const base = ["prepare", "--tailscale", "host", "--wait-minutes", "0"];
		const r = h.run([...base, "--ts-authkey-file", keyfile]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not join the tailnet");
		expect(r.stdout + r.stderr).not.toContain(AUTHKEY);
		for (const f of [
			"tailscaled.state",
			"tailscaled.state.new",
			"tailscaled.log",
			"tailscaled.pid",
		])
			expect(h.exists(`etc/neo/preboot/ts-unlock/${f}`), f).toBe(false);
		const again = h.run(base);
		expect(again.status).toBe(1);
		expect(again.stderr).toContain("--ts-authkey-file");
		expect(
			h.run(["prepare", "--check", "--tailscale", "host"]).stderr,
		).toContain("no Tailscale state");
	});

	test("a run with a used key keeps the node that an earlier run made", () => {
		h = new Host();
		const state = "etc/neo/preboot/ts-unlock/tailscaled.state";
		h.put(state, "an earlier node\n", 0o600);
		h.fx("ts-up-fails", "");
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const r = h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		expect(r.status).toBe(1);
		expect(readFileSync(h.path(state), "utf8")).toBe("an earlier node\n");
		expect(h.exists(`${state}.new`)).toBe(false);
	});

	// A key without the tag makes the node an ordinary device of the owner: the rule of the tag (443 and 2222 only) would not hold for it, and its key
	// would lie unencrypted on /boot. It must not join silently (M5, doubt 4).
	test("a key that does not carry the tag is refused: the node is stopped, its state is removed, the message names the tag", () => {
		h = new Host();
		// the node joined as a plain device: no tags on Self (another node of the tailnet carries the tag, which must not count)
		h.fx(
			"ts-status",
			[
				"{",
				'  "Self": {',
				'    "ID": "n1",',
				'    "UserID": 7',
				"  },",
				'  "Peer": {',
				'    "p1": {',
				'      "Tags": [',
				'        "tag:neod-unlock"',
				"      ]",
				"    }",
				"  }",
				"}",
				"",
			].join("\n"),
		);
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const r = h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("tag:neod-unlock");
		expect(r.stderr).toContain("untagged");
		expect(h.exists("etc/neo/preboot/ts-unlock/tailscaled.state")).toBe(false);
		expect(r.stdout + r.stderr).not.toContain(AUTHKEY);
		expect(r.stdout).not.toContain("joined the tailnet");
	});

	test("the node joins the control server of the host's own node, not the default one", () => {
		h = new Host();
		h.fx(
			"ts-prefs",
			[
				"{",
				'  "ControlURL": "https://control.example.com",',
				'  "RouteAll": false',
				"}",
				"",
			].join("\n"),
		);
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		const r = h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		expect(r.status, r.stderr).toBe(0);
		const up = h
			.calls()
			.find((c) => c.startsWith("tailscale ") && c.includes(" up "));
		expect(up).toContain("--login-server=https://control.example.com");
	});

	test("without a configured control server `up` gets no --login-server (the default one is used)", () => {
		h = new Host();
		const keyfile = join(h.dir, "authkey");
		writeFileSync(keyfile, `${AUTHKEY}\n`, { mode: 0o600 });
		h.run([
			"prepare",
			"--tailscale",
			"host",
			"--ts-authkey-file",
			keyfile,
			"--wait-minutes",
			"0",
		]);
		const up = h
			.calls()
			.find((c) => c.startsWith("tailscale ") && c.includes(" up "));
		expect(up).not.toContain("--login-server");
	});

	test("an existing node state stays when no key file is given", () => {
		h = new Host();
		h.put("etc/neo/preboot/ts-unlock/tailscaled.state", "old state\n", 0o600);
		const r = h.run(["prepare", "--tailscale", "host", "--wait-minutes", "0"]);
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/neo/preboot/ts-unlock/tailscaled.state")).toBe(
			"old state\n",
		);
		expect(h.calls().some((c) => c.startsWith("tailscale"))).toBe(false);
	});
});

// ---------------------------------------------------------------- check, pin

const REQUIRED = [
	"neo-preboot/bin/node",
	"neo-preboot/ssh-menu",
	"neo-preboot/package.json",
	"neo-preboot/conf.json",
	"neo-preboot/preboot/main.js",
	"neo-preboot/preboot/page-main.js",
	"neo-preboot/preboot/ssh-menu-main.js",
	"neo-preboot/statelock/recovery.js",
	"neo-preboot/statelock/header-backup.js",
	"neo-preboot/tls/cert.pem",
	"neo-preboot/tls/key.pem",
	"usr/sbin/cryptsetup",
	"root-AbC123/.ssh/authorized_keys",
	"scripts/init-premount/neo-preboot",
	"scripts/local-top/neo-preboot",
	"scripts/init-bottom/neo-preboot",
];
const TS_FILES = [
	"usr/sbin/tailscaled",
	"neo-preboot/ts/tailscaled.state",
	"etc/ssl/certs/ca-certificates.crt",
];
const BASE = [
	"bin",
	"etc/passwd",
	"usr/lib/x86_64-linux-gnu/libc.so.6",
	"root-AbC123/.profile",
];

function listing(drop: string[] = [], add: string[] = [], ts = true): string {
	return `${[...BASE, ...REQUIRED, ...(ts ? TS_FILES : []), ...add].filter((f) => !drop.includes(f)).join("\n")}\n`;
}

function bootHost(
	kernels: Record<string, string>,
	opts: { ts?: "host" | "off" } = {},
): Host {
	h = new Host();
	const ts = opts.ts ?? "host";
	// the config, written by the real library
	const w = spawnSync(
		TEST_BASH,
		[
			"-c",
			'. "$1/install/preboot/lib.sh"; pb_conf_write "$2" "$3" fresh "$4"',
			"bash",
			REPO,
			h.path("etc/neo/preboot.conf"),
			UUID,
			ts,
		],
		{
			env: {
				PATH: process.env.PATH,
				NEO_CONV_TESTING: "1",
				NEO_CONV_NOW: "1766300000",
			},
			encoding: "utf8",
		},
	);
	if (w.status !== 0) throw new Error(w.stderr);
	for (const [version, list] of Object.entries(kernels)) {
		h.put(`boot/initrd.img-${version}`, "image\n");
		h.fx(`lsinitramfs-initrd.img-${version}`, list);
		h.put(`boot/vmlinuz-${version}`, "kernel\n");
	}
	const entries = Object.keys(kernels)
		.map(
			(v) =>
				`menuentry 'Debian GNU/Linux, with Linux ${v}' --id 'gnulinux-${v}-advanced-6f365f67-aaaa' {\n  linux /vmlinuz-${v} root=UUID=6f365f67-aaaa ro\n}`,
		)
		.join("\n");
	h.put(
		"boot/grub/grub.cfg",
		`submenu 'Advanced options' --id 'gnulinux-advanced-6f365f67-aaaa' {\n${entries}\n}\n`,
	);
	return h;
}

describe("check", () => {
	test("a complete image is ok, and check.json says so", () => {
		bootHost({ "6.12.1": listing() });
		const r = h.run(["check"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("ok 6.12.1");
		const json = JSON.parse(h.read("var/lib/neo-preboot/check.json"));
		expect(json).toHaveLength(1);
		expect(json[0]).toMatchObject({ kernel: "6.12.1", ok: true, missing: [] });
		expect(typeof json[0].builtAt).toBe("number");
	});

	test("an image without the unlock program is a problem, and the exit code says so", () => {
		bootHost({ "6.12.1": listing(["neo-preboot/preboot/main.js"]) });
		const r = h.run(["check"]);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("problem 6.12.1");
		expect(r.stdout).toContain("missing: neo-preboot/preboot/main.js");
		const json = JSON.parse(h.read("var/lib/neo-preboot/check.json"));
		expect(json[0].ok).toBe(false);
		expect(json[0].missing).toContain("missing: neo-preboot/preboot/main.js");
	});

	test.each([
		"etc/neo/preboot/recovery/recovery-key",
		"etc/neo/preboot/recovery/neo-recovery-code",
		"etc/neo/neo.env",
		"var/lib/neo/neo.db",
		"var/lib/tailscale/tailscaled.state",
		"srv/stacks/x/compose.yaml",
		"home/user/notes",
		"root/.bash_history",
		"etc/ssh/ssh_host_ed25519_key",
	])("an image that contains %s is a problem", (forbidden) => {
		bootHost({ "6.12.1": listing([], [forbidden]) });
		const r = h.run(["check"]);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain(`forbidden: ${forbidden}`);
	});

	test("the Tailscale pieces are required only when tailscale=host", () => {
		bootHost({ "6.12.1": listing([], [], false) }, { ts: "off" });
		expect(h.run(["check"]).status).toBe(0);
		bootHost({ "6.12.1": listing([], [], false) }, { ts: "host" });
		const r = h.run(["check"]);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("missing: usr/sbin/tailscaled");
	});

	test("dnsmasq is required when neod wrote the locked DNS configs", () => {
		bootHost({ "6.12.1": listing() });
		h.put("etc/neo/unlock-dns/lan.conf", "user=root\n");
		expect(h.run(["check"]).stdout).toContain("missing: usr/sbin/dnsmasq");
	});

	test("a grub.cfg with an empty root= is a problem for every kernel", () => {
		bootHost({ "6.12.1": listing() });
		h.put("boot/grub/grub.cfg", "linux /vmlinuz-6.12.1 root= ro\n");
		const r = h.run(["check"]);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("an empty root=");
	});

	test("the exit code is the default kernel's: a bad older image does not fail it, a bad newest one does", () => {
		bootHost({
			"6.12.1": listing(["usr/sbin/cryptsetup"]),
			"6.12.2": listing(),
		});
		expect(h.run(["check"]).status).toBe(0);
		bootHost({
			"6.12.1": listing(),
			"6.12.2": listing(["usr/sbin/cryptsetup"]),
		});
		expect(h.run(["check"]).status).toBe(1);
	});

	test("--kernel checks one image and keeps the others' results", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		h.run(["check"]);
		h.fx("lsinitramfs-initrd.img-6.12.2", listing(["usr/sbin/cryptsetup"]));
		h.run(["check", "--kernel", "6.12.2"]);
		const json = JSON.parse(h.read("var/lib/neo-preboot/check.json")) as {
			kernel: string;
			ok: boolean;
		}[];
		expect(json.map((j) => [j.kernel, j.ok]).sort()).toEqual([
			["6.12.1", true],
			["6.12.2", false],
		]);
	});
});

describe("pin", () => {
	const pinned = () => h.read("var/lib/neo-preboot/pinned").trim();
	const setDefaults = () =>
		h.calls().filter((c) => c.startsWith("grub-set-default"));

	test("pins the newest kernel whose image passed", () => {
		bootHost({
			"6.12.1": listing(),
			"6.12.2": listing(),
			"6.12.10": listing(),
		});
		const r = h.run(["pin"]);
		expect(r.status, r.stderr).toBe(0);
		expect(setDefaults()).toEqual([
			"grub-set-default gnulinux-advanced-6f365f67-aaaa>gnulinux-6.12.10-advanced-6f365f67-aaaa",
		]);
		expect(pinned()).toBe("6.12.10");
	});

	test("never pins a kernel whose image failed", () => {
		bootHost({
			"6.12.1": listing(),
			"6.12.2": listing(["neo-preboot/preboot/main.js"]),
		});
		const r = h.run(["pin"]);
		expect(r.status, r.stderr).toBe(0);
		expect(pinned()).toBe("6.12.1");
		expect(setDefaults().join()).not.toContain("6.12.2");
	});

	test("with no passing image nothing changes and the exit code is 1", () => {
		bootHost({ "6.12.1": listing(["neo-preboot/preboot/main.js"]) });
		const r = h.run(["pin"]);
		expect(r.status).toBe(1);
		expect(setDefaults()).toEqual([]);
		expect(h.exists("var/lib/neo-preboot/pinned")).toBe(false);
	});

	test("a kernel whose GRUB entry is not there cannot be pinned", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		h.put(
			"boot/grub/grub.cfg",
			"submenu 'x' --id 'gnulinux-advanced-6f365f67-aaaa' {\n menuentry 'a' --id 'gnulinux-6.12.1-advanced-6f365f67-aaaa' {\n }\n}\n",
		);
		expect(h.run(["pin"]).status).toBe(0);
		expect(pinned()).toBe("6.12.1");
	});

	test("writes the GRUB drop-in (saved default, no PARTUUID) and runs update-grub only when it changed", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		const dropin = h.read("etc/default/grub.d/neo-preboot.cfg");
		expect(dropin).toContain("GRUB_DEFAULT=saved");
		expect(dropin).toContain("GRUB_DISABLE_LINUX_PARTUUID=true");
		expect(dropin).toContain("GRUB_DISABLE_LINUX_UUID=false");
		expect(h.calls().filter((c) => c === "update-grub")).toHaveLength(1);
		h.run(["pin"]);
		expect(h.calls().filter((c) => c === "update-grub")).toHaveLength(1);
	});
});

describe("the post-update hook", () => {
	const hook = (version: string) =>
		h.run(
			[version, `/boot/initrd.img-${version}`],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);

	test("is dormant on a host without preboot.conf", () => {
		h = new Host();
		const r = hook("6.12.1");
		expect(r.status).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("checks the new image, pins, and succeeds even when the image failed; the default does not move to the bad image", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		// a kernel update: the new image is broken
		h.put("boot/initrd.img-6.12.2", "image\n");
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.fx(
			"lsinitramfs-initrd.img-6.12.2",
			listing(["neo-preboot/preboot/main.js"]),
		);
		h.put(
			"boot/grub/grub.cfg",
			"submenu 'x' --id 'gnulinux-advanced-6f365f67-aaaa' {\n menuentry 'a' --id 'gnulinux-6.12.1-advanced-6f365f67-aaaa' {\n }\n menuentry 'b' --id 'gnulinux-6.12.2-advanced-6f365f67-aaaa' {\n }\n}\n",
		);
		const r = hook("6.12.2");
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		expect(
			h
				.calls()
				.filter((c) => c.startsWith("grub-set-default"))
				.join(),
		).not.toContain("6.12.2");
		const json = JSON.parse(h.read("var/lib/neo-preboot/check.json")) as {
			kernel: string;
			ok: boolean;
		}[];
		expect(json.find((j) => j.kernel === "6.12.2")?.ok).toBe(false);
	});

	test("a good new image becomes the default", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		h.put("boot/initrd.img-6.12.2", "image\n");
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.fx("lsinitramfs-initrd.img-6.12.2", listing());
		h.put(
			"boot/grub/grub.cfg",
			"submenu 'x' --id 'gnulinux-advanced-6f365f67-aaaa' {\n menuentry 'a' --id 'gnulinux-6.12.1-advanced-6f365f67-aaaa' {\n }\n menuentry 'b' --id 'gnulinux-6.12.2-advanced-6f365f67-aaaa' {\n }\n}\n",
		);
		expect(hook("6.12.2").status).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
	});
});

// a kernel update as apt runs it: the image is built and checked (post-update hook) before update-grub writes the entry
const GRUB_WITH = (...versions: string[]) =>
	`submenu 'x' --id 'gnulinux-advanced-6f365f67-aaaa' {\n${versions
		.map(
			(v) =>
				` menuentry '${v}' --id 'gnulinux-${v}-advanced-6f365f67-aaaa' {\n }\n`,
		)
		.join("")}}\n`;

function newKernel(version: string, files: string): void {
	h.put(`boot/initrd.img-${version}`, "image\n");
	h.put(`boot/vmlinuz-${version}`, "kernel\n");
	h.fx(`lsinitramfs-initrd.img-${version}`, files);
}

describe("the kernel hook (runs after update-grub)", () => {
	const kernelHook = () =>
		h.run(
			["6.12.2", "/boot/vmlinuz-6.12.2"],
			{ NEO_PREBOOT_BIN: CLI },
			KERNEL_HOOK,
		);

	test("is dormant on a host without preboot.conf", () => {
		h = new Host();
		const r = kernelHook();
		expect(r.status).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("pins the new kernel once update-grub has written its entry (check, pin without an entry, grub.cfg written, pin again)", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		newKernel("6.12.2", listing());
		// the initramfs hook: checks the image, pins, but grub.cfg has no entry for 6.12.2 yet
		expect(
			h.run(
				["6.12.2", "/boot/initrd.img-6.12.2"],
				{ NEO_PREBOOT_BIN: CLI },
				POST_UPDATE,
			).status,
		).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		// update-grub runs, then the kernel hook
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2"));
		const r = kernelHook();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
		expect(
			h
				.calls()
				.filter((c) => c.startsWith("grub-set-default"))
				.pop(),
		).toBe(
			"grub-set-default gnulinux-advanced-6f365f67-aaaa>gnulinux-6.12.2-advanced-6f365f67-aaaa",
		);
	});

	test("never pins a new kernel whose image failed the check, and still succeeds", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		newKernel("6.12.2", listing(["neo-preboot/preboot/main.js"]));
		h.run(
			["6.12.2", "/boot/initrd.img-6.12.2"],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2"));
		const r = kernelHook();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});

	test("after a kernel was removed, the default moves to a kernel that is still there", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		h.run(["pin"]);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
		rmSync(h.path("boot/initrd.img-6.12.2"));
		rmSync(h.path("boot/vmlinuz-6.12.2"));
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1"));
		expect(kernelHook().status).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});
});

// ---------------------------------------------------------------- refresh, status

// under pipefail `printf ... | head -n 20` fails when there is much more to say: check then ended without writing check.json
describe("check: an image that cannot be read says so at length", () => {
	test("the result is written and names the problem", () => {
		bootHost({ "6.12.1": "bin/sh\n" });
		h.fx(
			"lsinitramfs-noise",
			"zstd: /*stdin*\\: Data corruption detected\n".repeat(20_000),
		);
		const r = h.run(["check"]);
		expect(r.status).toBe(1);
		expect(h.read("var/lib/neo-preboot/check.json")).toContain('"ok":false');
	});
});

describe("refresh", () => {
	const inputs = (x: Host) => {
		x.put("etc/neo/preboot/authorized_keys", "keys\n", 0o600);
		x.put("etc/neo/preboot/net.env", "IFACE=enp0s2\n", 0o600);
		x.put("opt/neo/current/node/bin/node", "node\n", 0o755);
		x.put("opt/neo/current/app/dist/preboot/main.js", "main\n");
	};
	const rebuilds = () =>
		h.calls().filter((c) => c.startsWith("update-initramfs"));

	// QEMU proof E9: the keys came back, the path unit ran refresh beside "Rebuild now", and both builds wrote one image, which ended up broken
	test("two refreshes at the same time build one after the other", async () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.fx("update-initramfs-slow", "");
		const both = await Promise.all([
			h.start(["refresh", "--now"]),
			h.start(["refresh"]),
		]);
		expect(both).toEqual([0, 0]);
		expect(rebuilds()).not.toContain("update-initramfs OVERLAP");
		// the second one waited and found nothing left to do
		expect(rebuilds()).toEqual(["update-initramfs -u -k 6.12.1"]);
	});

	test("rebuilds on the first run, then only when an input changed", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		expect(h.run(["refresh"]).status).toBe(0);
		expect(rebuilds()).toEqual(["update-initramfs -u -k 6.12.1"]);
		expect(h.exists("var/lib/neo-preboot/inputs.sha256")).toBe(true);
		h.run(["refresh"]);
		expect(rebuilds()).toHaveLength(1);
		// a changed input, but the last rebuild is less than an hour ago
		h.put("etc/neo/preboot/net.env", "IFACE=enp3s0\n", 0o600);
		h.run(["refresh"]);
		expect(rebuilds()).toHaveLength(1);
		// ... unless asked to
		h.run(["refresh", "--now"]);
		expect(rebuilds()).toHaveLength(2);
		// an hour later the debounce is over
		h.put("etc/neo/preboot/net.env", "IFACE=enp4s0\n", 0o600);
		h.run(["refresh"], { NEO_CONV_NOW: String(1766300000 + 3601) });
		expect(rebuilds()).toHaveLength(3);
	});

	test("the step of an in-place encryption is an input: the image is rebuilt when it ends", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.put(
			"boot/efi/EFI/neod/inplace.json",
			'{"version":1,"step":"encrypt-running"}\n',
		);
		h.run(["refresh", "--now"]);
		expect(rebuilds()).toHaveLength(1);
		h.run(["refresh", "--now"]);
		expect(rebuilds()).toHaveLength(1);
		h.put(
			"boot/efi/EFI/neod/inplace.json",
			'{"version":1,"step":"encrypt-finished"}\n',
		);
		h.run(["refresh", "--now"]);
		expect(rebuilds()).toHaveLength(2);
	});

	test("runs check and pin after a rebuild", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.run(["refresh", "--now"]);
		expect(h.exists("var/lib/neo-preboot/check.json")).toBe(true);
		expect(h.exists("var/lib/neo-preboot/pinned")).toBe(true);
	});

	test("pins on every run, also when the inputs did not change or the rebuild is still debounced, but only an image that passed", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.run(["refresh", "--now"]);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		// a kernel update whose entry was missing when the post-update hook pinned
		newKernel("6.12.2", listing());
		h.run(
			["6.12.2", "/boot/initrd.img-6.12.2"],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2"));
		// unchanged inputs: no rebuild, but the pin follows
		expect(h.run(["refresh"]).status).toBe(0);
		expect(rebuilds()).toHaveLength(1);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
		// changed inputs inside the debounce window: no rebuild, the pin still runs
		newKernel("6.12.3", listing());
		h.run(
			["6.12.3", "/boot/initrd.img-6.12.3"],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2", "6.12.3"));
		h.put("etc/neo/preboot/net.env", "IFACE=enp3s0\n", 0o600);
		expect(h.run(["refresh"]).status).toBe(0);
		expect(rebuilds()).toHaveLength(1);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.3");
	});

	test("the pin of an unchanged refresh never takes an image that failed its check", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.run(["refresh", "--now"]);
		newKernel("6.12.2", listing(["neo-preboot/preboot/main.js"]));
		h.run(
			["6.12.2", "/boot/initrd.img-6.12.2"],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2"));
		// the hook held a reboot back, so the refresh builds again; the image is as bad as before
		expect(h.run(["refresh"]).status).toBe(1);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});

	test("a failed rebuild keeps the old hash, so the next run tries again, and exits 1", () => {
		bootHost({ "6.12.1": listing() });
		inputs(h);
		h.fx("update-initramfs-rc", "1\n");
		const r = h.run(["refresh", "--now"]);
		expect(r.status).toBe(1);
		expect(h.exists("var/lib/neo-preboot/inputs.sha256")).toBe(false);
		h.fx("update-initramfs-rc", "0\n");
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		expect(h.exists("var/lib/neo-preboot/inputs.sha256")).toBe(true);
	});

	test("a rebuilt image that fails its check is a failed rebuild: the reason comes last, and the reboot stays held back", () => {
		// the newer image is broken, the older one (not the pinned default before this run) passes
		bootHost({
			"6.12.1": listing(),
			"6.12.2": listing(["neo-preboot/preboot/main.js"]),
		});
		inputs(h);
		const r = h.run(["refresh", "--now"]);
		expect(r.status).toBe(1);
		// "Rebuild now" shows the last line
		expect(r.stderr.trim().split("\n").at(-1)).toMatch(
			/rebuilt image of 6\.12\.2 failed the check: .*main\.js.*held back/,
		);
		const checks = () =>
			JSON.parse(h.read("var/lib/neo-preboot/check.json")) as {
				kernel: string;
				ok: boolean;
			}[];
		expect(checks().find((c) => c.kernel === "unlock-build")?.ok).toBe(false);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		expect(h.exists("var/lib/neo-preboot/inputs.sha256")).toBe(false);
		// the next run builds again, and a good image ends the hold
		newKernel("6.12.2", listing());
		expect(h.run(["refresh"]).status).toBe(0);
		// two kernels, two refreshes: each built each
		expect(rebuilds()).toHaveLength(4);
		expect(checks().map((c) => c.kernel)).not.toContain("unlock-build");
	});

	test("does nothing on a host that is not encrypted", () => {
		h = new Host();
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		expect(rebuilds()).toEqual([]);
	});
});

// update-initramfs has no lock of its own and writes every build of a kernel to one <image>.new: an apt upgrade beside a refresh
describe("the image build lock (conf.d/neo-preboot.conf, which mkinitramfs sources)", () => {
	const CONF = join(
		REPO,
		"install/preboot/conf/initramfs.conf.d/neo-preboot.conf",
	);
	/** What mkinitramfs does: it has CONFDIR and outfile, sources conf.d in its own shell, then builds. */
	const build = (vars: string) => {
		const conf = join(h.dir, "neo-preboot.conf");
		writeFileSync(
			conf,
			readFileSync(CONF, "utf8").replaceAll("/run", join(h.dir, "run")),
		);
		const building = join(h.state, "building");
		const script = `${vars}\n. "${conf}"\nmkdir "${building}" 2>/dev/null || echo OVERLAP >>"${h.state}/calls"\n/bin/sleep 1\nrmdir "${building}" 2>/dev/null\necho "built MODULES=$MODULES"`;
		return new Promise<string>((resolve) => {
			const child = spawn("/bin/sh", ["-c", script], { env: h.env() });
			let out = "";
			child.stdout.on("data", (d) => {
				out += d;
			});
			child.on("close", (code) => resolve(`${code} ${out.trim()}`));
		});
	};
	const MKINITRAMFS = "CONFDIR=/etc/initramfs-tools; outfile=/boot/x.new";

	test("two builds run one after the other", async () => {
		h = new Host();
		mkdirSync(join(h.dir, "run"));
		const both = await Promise.all([build(MKINITRAMFS), build(MKINITRAMFS)]);
		expect(both).toEqual(["0 built MODULES=dep", "0 built MODULES=dep"]);
		expect(h.calls()).not.toContain("OVERLAP");
	});

	test("the copy inside the image takes no lock at boot, and a build without /run goes on", async () => {
		h = new Host();
		expect(await build(MKINITRAMFS)).toBe("0 built MODULES=dep");
		mkdirSync(join(h.dir, "run"));
		expect(await build("")).toBe("0 built MODULES=dep");
		expect(h.calls().filter((c) => c.startsWith("flock"))).toEqual([]);
	});
});

describe("status", () => {
	test("--json is an EncryptionStatus once neod adds its own fields", () => {
		bootHost({ "6.12.1": listing() });
		h.put("dev/disk/by-partuuid/" + UUID, "");
		h.fx(
			"cryptsetup-status",
			"/dev/mapper/neo-root is active and is in use.\n  type:    LUKS2\n  cipher:  aes-xts-plain64\n  keysize: 512 [bits]\n  sector size:  512 [bytes]\n",
		);
		h.fx(
			"cryptsetup-dump",
			"Keyslots:\n  0: luks2\n\tKey:        512 bits\n\tPBKDF:      argon2id\n  1: luks2\n\tPBKDF:      argon2id\n",
		);
		h.run(["pin"]);
		const r = h.run(["status", "--json"], { NEO_PREBOOT_FILE_AS_DEVICE: "1" });
		expect(r.status, r.stderr).toBe(0);
		const s = JSON.parse(r.stdout);
		const full = EncryptionStatus.parse({
			broken: null,
			recoveryKeyPresent: false,
			recoveryKeyUnseen: false,
			// neod adds these itself from the files it reads (the CLI does not print them)
			reencryptOnline: false,
			inplaceStep: null,
			inplaceReason: null,
			grubSavedEntry: null,
			sshLogins: 0,
			...s,
		});
		expect(full.configured).toBe(true);
		expect(full.layout).toBe("fresh");
		expect(full.device).toMatchObject({
			partUuid: UUID,
			cipher: "aes-xts-plain64",
			keySize: 512,
			sectorSize: 512,
			pbkdf: "argon2id",
			keyslots: [0, 1],
		});
		expect(full.pinnedKernel).toBe("6.12.1");
		expect(full.initramfs[0]).toMatchObject({ kernel: "6.12.1", ok: true });
		expect(full.sshPort).toBe(2222);
		expect(full.tailscale).toBe("host");
		expect(r.stdout).not.toMatch(/recovery|secret|password/i);
	});

	test("on a host that is not encrypted", () => {
		h = new Host();
		const r = h.run(["status", "--json"]);
		expect(r.status, r.stderr).toBe(0);
		const full = EncryptionStatus.parse({
			broken: null,
			recoveryKeyPresent: false,
			recoveryKeyUnseen: false,
			reencryptOnline: false,
			inplaceStep: null,
			inplaceReason: null,
			grubSavedEntry: null,
			sshLogins: 0,
			...JSON.parse(r.stdout),
		});
		expect(full.configured).toBe(false);
		expect(full.device).toBeNull();
		expect(h.run(["status"]).stdout).toContain("not an encrypted host");
	});
});

describe("the tool's guards", () => {
	test("a stray NEO_PREBOOT_ or NEO_CONV_ variable is refused outside the tests", () => {
		h = new Host();
		const r = h.run(["status"], { NEO_CONV_TESTING: "", NEO_PREBOOT_X: "1" });
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NEO_(PREBOOT|CONV)_/);
	});
	test("no or an unknown command prints the usage and exits 2", () => {
		h = new Host();
		expect(h.run([]).status).toBe(2);
		expect(h.run(["frobnicate"]).status).toBe(2);
		expect(h.run(["check", "--bogus"]).status).toBe(2);
	});
});

describe("ensure-packages: the one helper that makes a host ready for its first image build", () => {
	const encrypted = () => {
		h = new Host();
		h.put("etc/neo/preboot.conf", '{ "version": 1 }\n');
	};

	test("installs dropbear-initramfs, its options, the lean image setting and both kernel hooks; rebuilds nothing", () => {
		encrypted();
		const r = h.run(["ensure-packages"]);
		expect(r.status, r.stderr).toBe(0);
		expect(
			h
				.calls()
				.filter((c) => c.startsWith("apt-get"))
				.join("\n"),
		).toContain("install -y -qq --no-install-recommends dropbear-initramfs");
		expect(h.read("etc/dropbear/initramfs/dropbear.conf")).toContain("-p 2222");
		expect(h.read("etc/initramfs-tools/conf.d/neo-preboot.conf")).toMatch(
			/^MODULES=dep$/m,
		);
		for (const d of ["postinst.d", "postrm.d"]) {
			const f = `etc/kernel/${d}/zzz-neo-preboot-pin`;
			expect(h.read(f)).toBe(readFileSync(KERNEL_HOOK, "utf8"));
			expect(statSync(h.path(f)).mode & 0o777).toBe(0o755);
		}
		expect(h.calls().some((c) => c.includes("update-initramfs"))).toBe(false);
	});

	test("does not install the package again, and a second run changes nothing", () => {
		encrypted();
		h.fx("dropbear-installed", "1\n");
		expect(h.run(["ensure-packages"]).status).toBe(0);
		expect(h.calls().some((c) => c.startsWith("apt-get"))).toBe(false);
		const installs = h.calls().filter((c) => c.startsWith("install ")).length;
		expect(h.run(["ensure-packages"]).status).toBe(0);
		expect(h.calls().filter((c) => c.startsWith("install ")).length).toBe(
			installs,
		);
	});

	test("a failed apt run exits non-zero, with a warning, and the files are still in place", () => {
		encrypted();
		h.fx("apt-rc", "100\n");
		const r = h.run(["ensure-packages"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("dropbear-initramfs could not be installed");
		expect(h.exists("etc/dropbear/initramfs/dropbear.conf")).toBe(true);
	});

	test("--offline-first installs from the files that are there, without the network: no apt-get update, no download", () => {
		encrypted();
		const r = h.run(["ensure-packages", "--offline-first"]);
		expect(r.status, r.stderr).toBe(0);
		const apt = h.calls().filter((c) => c.startsWith("apt-get"));
		expect(apt).toHaveLength(1);
		expect(apt[0]).toContain("--no-download");
		expect(apt[0]).toContain("dropbear-initramfs");
		expect(h.exists("etc/dropbear/initramfs/dropbear.conf")).toBe(true);
	});

	test("--offline-first falls back to the network when the files do not do", () => {
		encrypted();
		h.fx("apt-offline-rc", "100\n");
		const r = h.run(["ensure-packages", "--offline-first"]);
		expect(r.status, r.stderr).toBe(0);
		const apt = h.calls().filter((c) => c.startsWith("apt-get"));
		expect(apt).toHaveLength(3);
		expect(apt[0]).toContain("--no-download");
		expect(apt[1]).toContain("update");
		expect(apt[2]).toContain(
			"install -y -qq --no-install-recommends dropbear-initramfs",
		);
		expect(apt[2]).not.toContain("--no-download");
		expect(r.stderr).toContain("trying the network");
	});

	test("--offline-first with the network down as well still fails like the plain run", () => {
		encrypted();
		h.fx("apt-offline-rc", "100\n");
		h.fx("apt-rc", "100\n");
		const r = h.run(["ensure-packages", "--offline-first"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("dropbear-initramfs could not be installed");
	});

	test("without the flag nothing changes: the network install, never --no-download; an unknown flag is a usage error", () => {
		encrypted();
		expect(h.run(["ensure-packages"]).status).toBe(0);
		expect(h.calls().some((c) => c.includes("--no-download"))).toBe(false);
		expect(h.run(["ensure-packages", "--offline"]).status).toBe(2);
	});

	test("refuses on a host that is not encrypted: nothing is installed", () => {
		h = new Host();
		const r = h.run(["ensure-packages"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("there is no /etc/neo/preboot.conf");
		expect(
			h
				.calls()
				.some((c) => c.startsWith("apt-get") || c.startsWith("install ")),
		).toBe(false);
	});
});

// ---------------------------------------------------------------- a build that failed (E9)

describe("a failed build of the unlock environment is in check.json until a build succeeds", () => {
	type Check = { kernel: string; ok: boolean; missing: string[] };
	const checks = () =>
		JSON.parse(h.read("var/lib/neo-preboot/check.json")) as Check[];
	const failed = () => checks().find((c) => c.kernel === "unlock-build");
	const rebuilds = () =>
		h.calls().filter((c) => c.startsWith("update-initramfs"));
	const built = (version: string) =>
		h.run(
			[version, `/boot/initrd.img-${version}`],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);

	test("checking one kernel on its own keeps every other verdict, the last one too", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		h.run(["check"]);
		expect(h.run(["check", "--kernel", "6.12.1"]).status).toBe(0);
		expect(checks().map((c) => c.kernel)).toEqual(["6.12.2", "6.12.1"]);
	});

	test("build-failed records it beside the kernels' verdicts, and the kept image stays the boot default", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["check"]);
		h.run(["pin"]);
		const r = h.run(["build-failed", "an authorized ssh key"]);
		expect(r.status, r.stderr).toBe(0);
		expect(failed()).toEqual({
			kernel: "unlock-build",
			ok: false,
			missing: ["an authorized ssh key"],
			builtAt: 1766300000000,
		});
		expect(checks().find((c) => c.kernel === "6.12.1")?.ok).toBe(true);
		expect(h.run(["pin"]).status).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});

	test("on a host that is not encrypted nothing is written", () => {
		h = new Host();
		expect(h.run(["build-failed", "an authorized ssh key"]).status).toBe(0);
		expect(h.exists("var/lib/neo-preboot/check.json")).toBe(false);
	});

	test("a full check keeps it (the old image passes, the build is still broken); a successful build removes it", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["build-failed", "an authorized ssh key"]);
		expect(h.run(["check"]).status).toBe(0);
		expect(failed()?.missing).toEqual(["an authorized ssh key"]);
		expect(built("6.12.1").status).toBe(0);
		expect(failed()).toBeUndefined();
		expect(checks().find((c) => c.kernel === "6.12.1")?.ok).toBe(true);
	});

	test("pin checks the images first when check.json holds nothing but the failure", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["build-failed", "an authorized ssh key"]);
		expect(h.run(["pin"]).status).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		expect(failed()).toBeDefined();
	});

	test("refresh rebuilds after a failure although the inputs are what they were, and inside the debounce hour", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		expect(rebuilds()).toHaveLength(1);
		// the owner's keys are gone and come back: the hash is the old one again, but the last build failed
		h.run(["build-failed", "an authorized ssh key"]);
		expect(h.run(["refresh"]).status).toBe(0);
		expect(rebuilds()).toHaveLength(2);
		expect(failed()).toBeUndefined();
	});

	test("a rebuild that fails is recorded; the reason the hook gave in the same run is kept", () => {
		bootHost({ "6.12.1": listing() });
		h.fx("update-initramfs-rc", "1\n");
		expect(h.run(["refresh", "--now"]).status).toBe(1);
		expect(failed()?.missing).toEqual([
			"update-initramfs failed: sudo update-initramfs -u -k 6.12.1 shows why",
		]);
		h.run(["build-failed", "an authorized ssh key"]);
		expect(h.run(["refresh", "--now"]).status).toBe(1);
		expect(failed()?.missing).toEqual(["an authorized ssh key"]);
		// an hour later the same build fails for another reason: the old text does not stay
		expect(
			h.run(["refresh", "--now"], { NEO_CONV_NOW: "1766303600" }).status,
		).toBe(1);
		expect(failed()?.missing?.[0]).toContain("update-initramfs failed");
	});
});

// ---------------------------------------------------------------- review M5: I1, I2 and the minors

describe("an apt build whose image fails the check holds the reboot (review M5, I1)", () => {
	type Check = { kernel: string; ok: boolean; missing: string[] };
	const checks = () =>
		JSON.parse(h.read("var/lib/neo-preboot/check.json")) as Check[];
	const failed = () => checks().find((c) => c.kernel === "unlock-build");
	const rebuilds = () =>
		h.calls().filter((c) => c.startsWith("update-initramfs"));
	const built = (version: string) =>
		h.run(
			[version, `/boot/initrd.img-${version}`],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
	const BAD = () => listing(["neo-preboot/preboot/main.js"]);

	test("a hold of refresh stays when apt builds the image again and it is bad again, and the next refresh builds again", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": BAD() });
		expect(h.run(["refresh", "--now"]).status).toBe(1);
		expect(built("6.12.2").status).toBe(0);
		expect(failed()?.missing?.[0]).toMatch(
			/image of 6\.12\.2 failed the check: .*main\.js/,
		);
		const before = rebuilds().length;
		expect(h.run(["refresh"]).status).toBe(1);
		expect(rebuilds().slice(before)).toEqual([
			"update-initramfs -u -k 6.12.2",
			"update-initramfs -u -k 6.12.1",
		]);
	});

	test("one kernel: apt overwrites its image with a bad one; the hold is there and `refresh --now` really builds", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		h.fx("lsinitramfs-initrd.img-6.12.1", BAD());
		expect(built("6.12.1").status).toBe(0);
		expect(failed()?.ok).toBe(false);
		const before = rebuilds().length;
		// the build of the refresh gives a good image again
		h.fx("lsinitramfs-initrd.img-6.12.1", listing());
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		expect(rebuilds().length).toBe(before + 1);
		expect(failed()).toBeUndefined();
	});

	test("an image that does not pass is rebuilt although no input changed and no hold was recorded", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		h.fx("lsinitramfs-initrd.img-6.12.1", BAD());
		h.run(["check"]);
		const before = rebuilds().length;
		expect(h.run(["refresh", "--now"]).status).toBe(1);
		expect(rebuilds().length).toBe(before + 1);
		expect(failed()?.ok).toBe(false);
	});

	test("a good build of one kernel does not end the hold of a kernel that has no image; `refresh --now` creates it", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		// the first build of a new kernel failed in the hook: there is a kernel and no image
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.run(["build-failed", "an authorized ssh key"]);
		expect(built("6.12.1").status).toBe(0);
		expect(failed()?.ok).toBe(false);
		h.fx("lsinitramfs-initrd.img-6.12.2", listing());
		const before = rebuilds().length;
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		expect(rebuilds().slice(before)).toEqual([
			"update-initramfs -c -k 6.12.2",
			"update-initramfs -u -k 6.12.1",
		]);
		expect(h.exists("boot/initrd.img-6.12.2")).toBe(true);
		expect(failed()).toBeUndefined();
	});

	test("a missing image that cannot be made keeps the hold", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.run(["build-failed", "an authorized ssh key"]);
		h.fx("update-initramfs-rc", "1\n");
		expect(h.run(["refresh", "--now"]).status).toBe(1);
		expect(failed()?.ok).toBe(false);
	});
});

describe("only the images of installed kernels are judged (review M5, I2)", () => {
	const kernels = () =>
		(
			JSON.parse(h.read("var/lib/neo-preboot/check.json")) as {
				kernel: string;
			}[]
		).map((c) => c.kernel);
	const leftovers = () => {
		// mkinitramfs creates <image>.new before it builds; update-initramfs keeps .dpkg-bak and .bak; an orphan has no kernel
		for (const n of ["6.12.1.new", "6.12.1.dpkg-bak", "6.12.1.bak", "5.10.0"]) {
			h.put(`boot/initrd.img-${n}`, "");
			h.fx(`lsinitramfs-initrd.img-${n}`, "nothing\n");
		}
	};

	test("leftovers and orphans never make a refresh refuse, and an orphan is named", () => {
		bootHost({ "6.12.1": listing() });
		leftovers();
		const r = h.run(["refresh", "--now"]);
		expect(r.status, r.stderr).toBe(0);
		expect(kernels()).toEqual(["6.12.1"]);
		expect(r.stdout).toContain(
			"ignored /boot/initrd.img-5.10.0: no kernel of that name is installed",
		);
		expect(r.stdout).not.toContain("initrd.img-6.12.1.new");
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});
});

describe("minors of review M5", () => {
	test("a pinned kernel that was removed while no other image passes is not left pinned", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["pin"]);
		rmSync(h.path("boot/initrd.img-6.12.1"));
		rmSync(h.path("boot/vmlinuz-6.12.1"));
		h.put("boot/initrd.img-6.12.2", "image\n");
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.fx(
			"lsinitramfs-initrd.img-6.12.2",
			listing(["neo-preboot/preboot/main.js"]),
		);
		h.run(["check"]);
		expect(h.run(["pin"]).status).toBe(1);
		expect(h.exists("var/lib/neo-preboot/pinned")).toBe(false);
	});

	test("the lock of the refresh is readable by root alone", () => {
		bootHost({ "6.12.1": listing() });
		h.put("run/neo-preboot-refresh.lock", "", 0o644);
		h.run(["refresh", "--now"]);
		expect(statSync(h.path("run/neo-preboot-refresh.lock")).mode & 0o777).toBe(
			0o600,
		);
	});

	test("check.json is replaced as a whole, never written in place", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["check"]);
		const old = h.read("var/lib/neo-preboot/check.json");
		linkSync(
			h.path("var/lib/neo-preboot/check.json"),
			h.path("var/lib/neo-preboot/check.json.seen"),
		);
		h.run(["build-failed", "an authorized ssh key"]);
		expect(h.read("var/lib/neo-preboot/check.json.seen")).toBe(old);
		h.run(["check"]);
		expect(h.read("var/lib/neo-preboot/check.json.seen")).toBe(old);
	});
});

// ---------------------------------------------------------------- review M5, fix round 1: N1 and m1 to m3

type Verdict = { kernel: string; ok: boolean; missing: string[] };
const verdicts = () =>
	JSON.parse(h.read("var/lib/neo-preboot/check.json")) as Verdict[];
const hold = () => verdicts().find((c) => c.kernel === "unlock-build");
const mtime = (version: string, seconds: number) =>
	utimesSync(h.path(`boot/initrd.img-${version}`), seconds, seconds);
/** A time after NEO_CONV_NOW of the other calls, so that a hold recorded before is not of this run. */
const LATER = { NEO_CONV_NOW: "1766303600" };

describe("one kernel that cannot be built does not stop the others (N1)", () => {
	const rebuilds = () =>
		h.calls().filter((c) => c.startsWith("update-initramfs"));
	/** 6.12.1 boots and holds the laptop's key; then that key is removed and `cannot` can no longer be built. */
	const sshKey = (name: string) => `ssh-ed25519 AAAAC3${name} ${name}`;
	const keyFile = (text: string) =>
		h.put("etc/neo/preboot/authorized_keys", text, 0o600);
	/** The authorized keys of the unlock environment, by the names in their comments. */
	const authorize = (...names: string[]) =>
		keyFile(`${names.map(sshKey).join("\n")}\n`);
	const image = (version: string) => h.read(`boot/initrd.img-${version}`);
	const lostLaptop = (kernels: string[], cannot: string[]) => {
		bootHost(Object.fromEntries(kernels.map((v) => [v, listing()])));
		authorize("laptop", "phone");
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		expect(h.read("boot/initrd.img-6.12.1")).toContain("laptop");
		authorize("phone");
		h.fx("update-initramfs-fails", `${cannot.join("\n")}\n`);
	};

	test("a kernel without an image whose `-c` fails: the image that boots is rebuilt, the reboot stays held back", () => {
		lostLaptop(["6.12.1"], ["6.12.2"]);
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.run(["build-failed", "the network driver"]);
		const r = h.run(["refresh", "--now"], LATER);
		expect(r.status).toBe(1);
		expect(h.read("boot/initrd.img-6.12.1")).not.toContain("laptop");
		expect(rebuilds().slice(-2)).toEqual([
			"update-initramfs -c -k 6.12.2",
			"update-initramfs -u -k 6.12.1",
		]);
		expect(hold()?.missing).toEqual([
			"update-initramfs failed: sudo update-initramfs -c -k 6.12.2 shows why",
		]);
		// the rebuilt image was judged and stays the boot default
		expect(verdicts().find((c) => c.kernel === "6.12.1")?.ok).toBe(true);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		expect(h.exists("var/lib/neo-preboot/check.json")).toBe(true);
	});

	test("a newer kernel whose rebuild fails does not keep the older image from being rebuilt", () => {
		lostLaptop(["6.12.1", "6.12.2"], ["6.12.2"]);
		const r = h.run(["refresh", "--now"], LATER);
		expect(r.status).toBe(1);
		expect(h.read("boot/initrd.img-6.12.1")).not.toContain("laptop");
		expect(r.stderr.trim().split("\n").at(-1)).toMatch(
			/-u -k 6\.12\.2.*held back.*The next boot takes 6\.12\.1$/,
		);
		expect(hold()?.ok).toBe(false);
	});

	// review M5 fix 2, n1: the newer image still passes by its file list and still holds the removed key; after a power cut GRUB boots what is pinned
	test("the outdated image of the newer kernel is not pinned, not by this run and not by a later check and pin", () => {
		lostLaptop(["6.12.1", "6.12.2"], ["6.12.2"]);
		expect(h.run(["refresh", "--now"], LATER).status).toBe(1);
		const newer = () => verdicts().find((c) => c.kernel === "6.12.2");
		expect(h.read("boot/initrd.img-6.12.2")).toContain("laptop");
		expect(newer()?.ok).toBe(false);
		expect(newer()?.missing.join()).toContain("not rebuilt since its inputs");
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		// the kernel hooks of apt check and pin again
		h.run(["check"]);
		expect(h.run(["pin"]).status).toBe(0);
		expect(newer()?.ok).toBe(false);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
		// once it can be built again it is a checked image like any other
		h.fx("update-initramfs-fails", "");
		expect(h.run(["refresh", "--now"], LATER).status).toBe(0);
		expect(newer()?.ok).toBe(true);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
		expect(hold()).toBeUndefined();
	});

	// review M5 fix 2, n3
	test.each([
		["after a failed build", true],
		["after an input changed", false],
	])(
		"update-initramfs that exits 0 and builds nothing is a failed refresh (%s)",
		(_name, held) => {
			lostLaptop(["6.12.1"], []);
			h.fx("update-initramfs-noop", "");
			if (held) h.run(["build-failed", "the network driver"]);
			const hash = h.read("var/lib/neo-preboot/inputs.sha256");
			const r = h.run(["refresh", "--now"], LATER);
			expect(r.status, r.stdout + r.stderr).toBe(1);
			expect(r.stderr).toContain("update-initramfs built nothing");
			expect(r.stderr).toContain("update-initramfs.conf");
			expect(r.stderr).toContain("No image passes the check");
			expect(hold()?.ok).toBe(false);
			expect(h.read("var/lib/neo-preboot/inputs.sha256")).toBe(hash);
		},
	);

	test("a hold dated after now (the clock was set back) ends when every kernel was built and passed", () => {
		lostLaptop(["6.12.1"], []);
		h.run(["build-failed", "the network driver"], {
			NEO_CONV_NOW: "1900000000",
		});
		const r = h.run(["refresh", "--now"], LATER);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(hold()).toBeUndefined();
	});

	// review of the merge, m1: the inputs are those of the last full build again, and the newer image still holds the key that came and went
	test("a key added and removed again while builds fail is in no image that is booted by choice", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		authorize("phone");
		expect(h.run(["refresh", "--now"]).status).toBe(0);
		authorize("phone", "laptop");
		h.fx("update-initramfs-fails", "6.12.1\n");
		expect(h.run(["refresh", "--now"], LATER).status).toBe(1);
		expect(image("6.12.2")).toContain("laptop");
		authorize("phone");
		h.fx("update-initramfs-fails", "6.12.2\n");
		expect(h.run(["refresh", "--now"], LATER).status).toBe(1);
		expect(image("6.12.1")).not.toContain("laptop");
		expect(verdicts().find((c) => c.kernel === "6.12.2")?.ok).toBe(false);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});

	// review of the merge, m2: the path unit runs `refresh` without --now
	test("a removed key is built out at once, inside the hour in which refresh pauses; an added one waits", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		authorize("phone", "laptop");
		expect(h.run(["refresh"]).status).toBe(0);
		const built = rebuilds().length;
		authorize("phone", "laptop", "tablet");
		expect(h.run(["refresh"]).status).toBe(0);
		expect(rebuilds()).toHaveLength(built);
		authorize("phone", "tablet");
		const r = h.run(["refresh"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("an ssh key was removed");
		expect(image("6.12.1")).not.toContain("laptop");
		expect(image("6.12.2")).not.toContain("laptop");
		// once: what was removed is in no image any more
		h.run(["refresh"]);
		expect(rebuilds()).toHaveLength(built + 2);
	});

	test("a key that only a build of apt took, and that is gone again, is built out although the inputs are the stored ones", () => {
		bootHost({ "6.12.1": listing() });
		authorize("phone");
		expect(h.run(["refresh"]).status).toBe(0);
		authorize("phone", "laptop");
		h.run(["refresh"]);
		newKernel("6.12.2", listing());
		// what apt's build would do: the image holds both keys, and its hook notes them (preboot-hook.test.ts)
		h.put(
			"boot/initrd.img-6.12.2",
			`image\n${sshKey("phone")}\n${sshKey("laptop")}\n`,
		);
		h.put(
			"var/lib/neo-preboot/keys.seen",
			`${sshKey("phone")}\n${sshKey("laptop")}\n`,
		);
		h.run(
			["6.12.2", "/boot/initrd.img-6.12.2"],
			{ NEO_PREBOOT_BIN: CLI },
			POST_UPDATE,
		);
		authorize("phone");
		expect(h.run(["refresh"]).status).toBe(0);
		expect(image("6.12.2")).not.toContain("laptop");
	});

	test("a key removed while the images are built is dealt with in the same run", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		authorize("phone", "laptop");
		h.fx("keys-after-6.12.2", `${sshKey("phone")}\n`);
		const r = h.run(["refresh", "--now"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(image("6.12.1")).not.toContain("laptop");
		expect(image("6.12.2")).not.toContain("laptop");
	});

	// review of the merge fix, n1: the file is the same before and after the run, and one image got the key in between
	test("a key added and removed again within one run stays in no image", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		authorize("phone");
		h.fx("keys-before-6.12.1", `${sshKey("phone")}\n${sshKey("laptop")}\n`);
		h.fx("keys-after-6.12.1", `${sshKey("phone")}\n`);
		const r = h.run(["refresh", "--now"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(image("6.12.1")).not.toContain("laptop");
		expect(image("6.12.2")).not.toContain("laptop");
		expect(rebuilds()).toHaveLength(4);
	});

	// review of n1 to n7, m4: the file is the same before and after, one kernel cannot be built, and the others copied the key that came and went
	test.each([
		["a kernel cannot be built", "fails"],
		["an image fails its check", "check"],
	])(
		"a key added and removed again within one run is built out although %s",
		(_name, how) => {
			bootHost({ "6.12.1": listing(), "6.12.2": listing() });
			authorize("phone");
			expect(h.run(["refresh", "--now"]).status).toBe(0);
			h.run(["build-failed", "the network driver"]);
			h.fx("keys-before-6.12.2", `${sshKey("phone")}\n${sshKey("laptop")}\n`);
			h.fx("keys-after-6.12.2", `${sshKey("phone")}\n`);
			if (how === "fails") h.fx("update-initramfs-fails", "6.12.1\n");
			else
				h.fx(
					"lsinitramfs-initrd.img-6.12.1",
					listing(["neo-preboot/preboot/main.js"]),
				);
			const r = h.run(["refresh", "--now"], LATER);
			expect(r.status, r.stdout + r.stderr).toBe(1);
			expect(image("6.12.2")).not.toContain("laptop");
			expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.2");
			expect(hold()?.ok).toBe(false);
		},
	);

	// m5: what is not noted is not trusted
	test.each([
		["is gone", undefined],
		["is empty", ""],
		["holds only zeros", "\0\0\0\0\n"],
	])(
		"a record of the keys that %s is not trusted: every image is built at once, one time",
		(_name, text) => {
			bootHost({ "6.12.1": listing(), "6.12.2": listing() });
			authorize("phone", "laptop");
			expect(h.run(["refresh"]).status).toBe(0);
			const built = rebuilds().length;
			authorize("phone");
			if (text === undefined) rmSync(h.path("var/lib/neo-preboot/keys.seen"));
			else h.put("var/lib/neo-preboot/keys.seen", text);
			const r = h.run(["refresh"]);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(r.stdout).toContain("is not noted: rebuilding them at once");
			expect(image("6.12.1")).not.toContain("laptop");
			expect(image("6.12.2")).not.toContain("laptop");
			h.run(["refresh"]);
			expect(rebuilds()).toHaveLength(built + 2);
		},
	);

	test("a record with a zero byte in it still names its keys", () => {
		bootHost({ "6.12.1": listing() });
		authorize("phone", "laptop");
		expect(h.run(["refresh"]).status).toBe(0);
		const seen = () =>
			h.put(
				"var/lib/neo-preboot/keys.seen",
				`\0\0\n${sshKey("phone")}\n${sshKey("laptop")}\n`,
			);
		seen();
		expect(h.run(["refresh"]).stdout).toContain("the inputs did not change");
		seen();
		authorize("phone");
		const r = h.run(["refresh"]);
		expect(r.stdout).toContain("an ssh key was removed");
		expect(image("6.12.1")).not.toContain("laptop");
	});

	test("a record that cannot be written is said, and the run does not build again and again", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		authorize("phone");
		h.fx("keys-unnoted", "");
		const r = h.run(["refresh", "--now"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stderr).toContain("could not be noted");
		expect(rebuilds()).toHaveLength(2);
	});

	// review of the merge fix, n3
	test("a changed comment, option or comment line is not a removed key", () => {
		bootHost({ "6.12.1": listing() });
		keyFile(
			`# the old phone\ncommand="/neo-preboot/ssh-menu",no-port-forwarding ${sshKey("phone")}\n`,
		);
		expect(h.run(["refresh"]).status).toBe(0);
		keyFile(
			`command="/neo-preboot/ssh-menu" ssh-ed25519 AAAAC3phone the phone, renamed\n`,
		);
		const r = h.run(["refresh"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).not.toContain("removed");
		expect(r.stdout).toContain("less than an hour ago");
		expect(rebuilds()).toHaveLength(1);
	});

	test("every installed kernel is tried and every failure is named", () => {
		lostLaptop(["6.12.1", "6.12.2", "6.12.3"], ["6.12.2", "6.12.3"]);
		const r = h.run(["refresh", "--now"], LATER);
		expect(r.status).toBe(1);
		expect(h.read("boot/initrd.img-6.12.1")).not.toContain("laptop");
		expect(hold()?.missing).toEqual([
			"update-initramfs failed: sudo update-initramfs -u -k 6.12.3, sudo update-initramfs -u -k 6.12.2 shows why",
		]);
		expect(r.stderr).toContain("update-initramfs failed for 6.12.3");
		expect(r.stderr).toContain("update-initramfs failed for 6.12.2");
	});
});

describe("a hold and a verdict count only for the images they are about (m1 to m3)", () => {
	const HELD_AT = 1766300000;

	test("build-ok keeps a hold that is newer than the images: a build of apt failed after they were written", () => {
		bootHost({ "6.12.1": listing() });
		mtime("6.12.1", HELD_AT - 100);
		h.run(["check"]);
		h.run(["build-failed", "an authorized ssh key"]);
		h.run(["build-ok"]);
		expect(hold()?.ok).toBe(false);
	});

	test("build-ok keeps a hold while one kernel still has the image from before it", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		mtime("6.12.1", HELD_AT - 100);
		mtime("6.12.2", HELD_AT + 100);
		h.run(["check"]);
		h.run(["build-failed", "an authorized ssh key"]);
		h.run(["build-ok"]);
		expect(hold()?.ok).toBe(false);
		mtime("6.12.1", HELD_AT + 100);
		h.run(["check"]);
		h.run(["build-ok"]);
		expect(hold()).toBeUndefined();
	});

	test("two writers of check.json at the same time keep both entries", async () => {
		bootHost({ "6.12.1": listing() });
		h.run(["check"]);
		h.put("boot/initrd.img-6.12.2", "image\n");
		h.put("boot/vmlinuz-6.12.2", "kernel\n");
		h.fx("lsinitramfs-initrd.img-6.12.2", listing());
		// both have read the old file before either has replaced it, unless one waits for the other
		writeFileSync(
			join(h.bin, "mv"),
			'#!/bin/sh\n/bin/sleep 1\nexec /bin/mv "$@"\n',
			{ mode: 0o755 },
		);
		const both = await Promise.all([
			h.start(["build-failed", "an authorized ssh key"]),
			h.start(["check", "--kernel", "6.12.2"]),
		]);
		expect(both).toEqual([0, 0]);
		expect(
			verdicts()
				.map((c) => c.kernel)
				.sort(),
		).toEqual(["6.12.1", "6.12.2", "unlock-build"]);
		expect(statSync(h.path("run/neo-preboot-check.lock")).mode & 0o777).toBe(
			0o600,
		);
	});

	test("a verdict that cannot be written removes check.json, so that nothing allows a reboot", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["check"]);
		writeFileSync(join(h.bin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const r = h.run(["build-failed", "an authorized ssh key"]);
		expect(r.status).not.toBe(0);
		expect(h.exists("var/lib/neo-preboot/check.json")).toBe(false);
		expect(readdirSync(h.path("var/lib/neo-preboot"))).not.toContainEqual(
			expect.stringContaining(".new."),
		);
		// nor does a check pass whose verdict is lost
		expect(h.run(["check"]).status).not.toBe(0);
		// and a refresh ends as a failed one, not in the middle
		const refresh = h.run(["refresh", "--now"]);
		expect(refresh.status).toBe(1);
		expect(refresh.stderr).toContain("A reboot is held back");
	});

	// review M5 fix 2, n4: removing the file would take the reason of the refused reboot away
	test.each(["unlock-build", "boot-split"])(
		"a verdict that cannot be written leaves a check.json that holds a reboot back (%s)",
		(entry) => {
			bootHost({ "6.12.1": listing() });
			h.run(["check"]);
			const held = `[{"kernel":"${entry}","ok":false,"missing":["x"],"builtAt":1}]\n`;
			h.put("var/lib/neo-preboot/check.json", held);
			writeFileSync(join(h.bin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			const r = h.run(["check"]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("stays as it was");
			expect(h.read("var/lib/neo-preboot/check.json")).toBe(held);
			expect(readdirSync(h.path("var/lib/neo-preboot"))).not.toContainEqual(
				expect.stringContaining(".new."),
			);
		},
	);

	// review M5 fix 2, n2
	test("an image that was replaced while it was listed does not get the old listing's verdict", () => {
		bootHost({ "6.12.1": listing() });
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1"));
		mtime("6.12.1", HELD_AT - 100);
		h.fx("lsinitramfs-swaps", "");
		h.run(["check"]);
		expect((verdicts()[0] as Verdict & { builtAt: number }).builtAt).toBe(
			(HELD_AT - 100) * 1000,
		);
		expect(h.run(["pin"]).status).not.toBe(0);
	});

	test("a verdict older than its image is none: refresh builds again although no input changed", () => {
		bootHost({ "6.12.1": listing() });
		h.run(["refresh", "--now"]);
		const before = h.calls().filter((c) => c.startsWith("update-initramfs"));
		// apt wrote the image and the power was lost before the post-update check
		mtime("6.12.1", HELD_AT + 500_000);
		expect(h.run(["refresh"]).status).toBe(0);
		expect(
			h.calls().filter((c) => c.startsWith("update-initramfs")),
		).toHaveLength(before.length + 1);
	});

	test("pin does not take an image that was written after its verdict", () => {
		bootHost({ "6.12.1": listing(), "6.12.2": listing() });
		h.put("boot/grub/grub.cfg", GRUB_WITH("6.12.1", "6.12.2"));
		h.run(["check"]);
		mtime("6.12.2", HELD_AT + 500_000);
		expect(h.run(["pin"]).status).toBe(0);
		expect(h.read("var/lib/neo-preboot/pinned").trim()).toBe("6.12.1");
	});
});
