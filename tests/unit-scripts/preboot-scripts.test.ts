import { spawn } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { FakeHost, SCRIPTS } from "./preboot-hook-fixture.js";

// install/preboot/scripts/*/neo-preboot: the boot scripts of the unlock environment (init-premount, local-top, init-bottom), run with command stand-ins
// in a fake image root. POSIX sh, run under dash when it exists.

let h: FakeHost;
afterEach(() => h?.cleanup());

const PREMOUNT = join(SCRIPTS, "init-premount/neo-preboot");
const LOCAL_TOP = join(SCRIPTS, "local-top/neo-preboot");
const BOTTOM = join(SCRIPTS, "init-bottom/neo-preboot");

/** The image root of a locked boot: /neo-preboot with its pieces. */
function image(opts: { ts?: boolean; dns?: boolean } = {}) {
	h = new FakeHost();
	const { ts = true, dns = true } = opts;
	h.put("neo-preboot/conf.json", '{"iface":"enp0s2"}\n');
	mkdirSync(h.path("neo-preboot/bin"), { recursive: true });
	symlinkSync(join(h.bin, "node"), h.path("neo-preboot/bin/node"));
	h.put("neo-preboot/preboot/main.js", "// main\n");
	if (ts)
		h.put(
			"neo-preboot/ts/tailscaled.state",
			"state of the unlock node\n",
			0o600,
		);
	if (dns) {
		h.put(
			"neo-preboot/dns/lan.conf",
			"listen-address=192.168.1.2\nuser=root\n",
		);
		h.put("neo-preboot/dns/ts.conf", "listen-address=100.64.0.3\nuser=root\n");
	}
	return h;
}

describe("init-premount", () => {
	test("does nothing on a system without /neo-preboot", () => {
		h = new FakeHost();
		const r = h.sh(PREMOUNT);
		expect(r.status, r.stderr).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("prereqs: after dropbear", () => {
		image();
		expect(h.sh(PREMOUNT, ["prereqs"]).stdout.trim()).toBe("dropbear");
	});

	test("brings up lo and the network, tailscaled on a tmpfs copy of its state, and dnsmasq once per config", () => {
		image();
		const r = h.sh(PREMOUNT);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const lo = calls.indexOf("ip link set lo up");
		const net = calls.indexOf("configure_networking");
		expect(lo).toBeGreaterThanOrEqual(0);
		expect(net).toBeGreaterThan(lo);
		expect(calls).toContain("modprobe tun");
		expect(
			calls.some(
				(c) => c.startsWith("mknod ") && c.endsWith("/dev/net/tun c 10 200"),
			),
		).toBe(true);
		const ts = calls.find((c) => c.startsWith("tailscaled "));
		expect(ts).toContain("TS_NO_LOGS_NO_SUPPORT=true");
		expect(ts).toContain("--tun=tailscale0");
		expect(ts).toContain(
			`--state=${h.root}/run/neo-preboot/ts/tailscaled.state`,
		);
		expect(ts).toContain(`--socket=${h.root}/run/neo-preboot/ts/sock`);
		// the copy is the one tailscaled writes to; the image's file is left alone, and the copy is private
		const copy = join(h.root, "run/neo-preboot/ts/tailscaled.state");
		expect(statSync(copy).mode & 0o777).toBe(0o600);
		expect(statSync(join(h.root, "run/neo-preboot")).mode & 0o777).toBe(0o700);
		const dns = calls.filter((c) => c.startsWith("dnsmasq "));
		expect(dns).toHaveLength(2);
		expect(dns[0]).toContain(`--conf-file=${h.root}/neo-preboot/dns/lan.conf`);
		expect(dns[1]).toContain(`--conf-file=${h.root}/neo-preboot/dns/ts.conf`);
		// the PID of tailscaled is recorded for init-bottom
		const pids = readFileSync(join(h.root, "run/neo-preboot/pids"), "utf8")
			.trim()
			.split("\n");
		expect(pids).toHaveLength(1);
		expect(Number(pids[0])).toBeGreaterThan(1);
	});

	test("no DNS config: no dnsmasq. No Tailscale state: no tailscaled, no tun", () => {
		image({ ts: false, dns: false });
		const r = h.sh(PREMOUNT);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		expect(calls.some((c) => c.startsWith("dnsmasq"))).toBe(false);
		expect(calls.some((c) => c.startsWith("tailscaled"))).toBe(false);
		expect(calls).not.toContain("modprobe tun");
		expect(calls).toContain("configure_networking");
	});

	test("only the lan config present: one dnsmasq", () => {
		image({ dns: false });
		h.put("neo-preboot/dns/lan.conf", "user=root\n");
		h.sh(PREMOUNT);
		expect(h.calls().filter((c) => c.startsWith("dnsmasq "))).toHaveLength(1);
	});

	test("the test switches are ignored without NEO_CONV_TESTING", () => {
		image();
		const r = h.sh(PREMOUNT, [], { NEO_CONV_TESTING: "" });
		// the real paths (/neo-preboot) do not exist on this machine: nothing happens
		expect(r.status).toBe(0);
		expect(h.calls()).toEqual([]);
	});
});

describe("local-top", () => {
	test("exits 0 at once when the mapper exists", () => {
		image();
		h.put("dev/mapper/neo-root", "");
		const r = h.sh(LOCAL_TOP);
		expect(r.status, r.stderr).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("does nothing without /neo-preboot", () => {
		h = new FakeHost();
		expect(h.sh(LOCAL_TOP).status).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("runs the unlock program with the config and goes on when it succeeds", () => {
		image();
		const r = h.sh(LOCAL_TOP);
		expect(r.status, r.stderr).toBe(0);
		expect(h.calls()).toEqual([
			`node ${h.root}/neo-preboot/preboot/main.js ${h.root}/neo-preboot/conf.json`,
		]);
	});

	test("starts the program again after a non-zero exit, with a back-off, and never ends in a shell", () => {
		image();
		h.setFx("node-rcs", "1\n1\n0\n");
		const r = h.sh(LOCAL_TOP);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		expect(calls.filter((c) => c.startsWith("node "))).toHaveLength(3);
		expect(calls.filter((c) => c === "sleep 5")).toHaveLength(2);
		expect(calls.some((c) => c.startsWith("sh ") || c === "sh")).toBe(false);
		expect(r.stderr).toContain("starting it again");
	});
});

describe("init-bottom", () => {
	const start = (): Promise<number> =>
		new Promise((resolve) => {
			const p = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
			p.unref();
			resolve(p.pid as number);
		});
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	test("stops tailscaled and dnsmasq, removes the tmpfs state copy, leaves attempts, opened and resume.key, and does not touch the network", async () => {
		image();
		const ts = await start();
		const dns = await start();
		h.put("run/neo-preboot/pids", `${ts}\n`);
		h.put("run/neo-preboot/dnsmasq-lan.pid", `${dns}\n`);
		h.put("run/neo-preboot/ts/tailscaled.state", "copy\n", 0o600);
		h.put("run/neo-preboot/attempts", '{"at":"x"}\n', 0o600);
		h.put("run/neo-preboot/opened", "{}\n", 0o600);
		h.put("run/neo-preboot/resume.key", "secret\n", 0o600);
		const r = h.sh(BOTTOM);
		expect(r.status, r.stderr).toBe(0);
		await new Promise((res) => setTimeout(res, 200));
		expect(alive(ts)).toBe(false);
		expect(alive(dns)).toBe(false);
		const files = readdirSync(join(h.root, "run/neo-preboot")).sort();
		expect(files).toEqual(["attempts", "opened", "resume.key"]);
		// dropbear-initramfs brings the interfaces down; ours must not flush or down anything
		expect(h.calls().some((c) => c.startsWith("ip "))).toBe(false);
	});

	test("is quiet when nothing was started", () => {
		image();
		const r = h.sh(BOTTOM);
		expect(r.status, r.stderr).toBe(0);
	});

	test("does nothing without /neo-preboot", () => {
		h = new FakeHost();
		h.put("run/neo-preboot/attempts", "x\n");
		expect(h.sh(BOTTOM).status).toBe(0);
	});
});
