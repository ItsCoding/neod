import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

const remote = `/var/tmp/neo-net-test-${process.pid}`;
const SCRIPTS = `${remote}/a/neo/install`;
const INTERFACES = "/etc/network/interfaces";
const NIC = "neo-test0";
const MAC = "52:54:00:aa:bb:cc";

const fixture = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`./fixtures/net/${name}`, import.meta.url)),
		"utf8",
	);

/** Runs a script of the release with `input` on stdin, in the container. */
function render(script: string, input: string, ...args: string[]) {
	const r = spawnSync(
		"docker",
		["exec", "-i", container, "bash", `${SCRIPTS}/net/${script}`, ...args],
		{ input, encoding: "utf8" },
	);
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** The installer as the tests need it: bridge stage on, the dummy NIC allowed. */
const installNet = (...flags: string[]) =>
	run([
		"env",
		"NEO_NET_ALLOW_DUMMY=1",
		"bash",
		`${SCRIPTS}/install.sh`,
		"--yes",
		"--allow-tcg",
		...flags,
	]);

/** Starts the installer without waiting; resolves with its result when it ends. */
function installNetBackground(...flags: string[]) {
	const child = spawn(
		"docker",
		[
			"exec",
			"-e",
			"NEO_NET_ALLOW_DUMMY=1",
			container,
			"bash",
			`${SCRIPTS}/install.sh`,
			"--yes",
			"--allow-tcg",
			...flags,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => {
		out += d;
	});
	child.stderr.on("data", (d) => {
		err += d;
	});
	const done = new Promise<{ status: number; out: string; err: string }>(
		(resolve) => {
			child.on("close", (code) => resolve({ status: code ?? -1, out, err }));
		},
	);
	return { done, output: () => out + err };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, probe: () => boolean, timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(500);
	}
}

/**
 * Waits for the installer's own word that br0 is up (the apply unit has finished and, on NetworkManager, br0 and its port are
 * connected). The framed message with `sudo neo-net-confirm` comes earlier, while the change is still being made, and the
 * bridge device exists long before it is up: neither says that the state can be read.
 */
async function bridgeIsUp(job: {
	done: Promise<{ status: number; out: string; err: string }>;
	output(): string;
}) {
	// An installer that ends first (the change rolled back or failed) never says "br0 is up": fail at once with what it
	// said, not after the 20 minutes of the wait.
	let ended: { status: number; out: string; err: string } | undefined;
	void job.done.then((r) => {
		ended = r;
	});
	await until(
		"br0 to be up",
		() => {
			if (job.output().includes("br0 is up;")) return true;
			if (ended) {
				throw new Error(
					`the installer ended (status ${ended.status}) before br0 was up:\n${ended.out}${ended.err}`,
				);
			}
			return false;
		},
		20 * 60_000,
	);
}

const exists = (path: string) => run(["test", "-e", path]).status === 0;
/** Writes a file in the container exactly as it is (no shell, no escapes). */
const writeRemote = (path: string, content: string) => {
	const r = spawnSync("docker", ["exec", "-i", container, "tee", path], {
		input: content,
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`could not write ${path}: ${r.stderr}`);
};
/**
 * Seconds until a transient timer fires (its monotonic elapse time against the uptime); negative for a timer that has none.
 * systemctl prints the time as a span ("1min 28.5s"), systemd-analyze turns it into microseconds.
 */
const timerLeft = (timer: string) => {
	const us = Number(
		sh(
			`systemd-analyze timespan "$(systemctl show ${timer} -p NextElapseUSecMonotonic --value)" | awk '$2 ~ /^[0-9]+$/ {print $2}'`,
		).trim(),
	);
	const up = Number(sh("cut -d' ' -f1 /proc/uptime").trim());
	return us / 1e6 - up;
};
const timerActive = (timer: string) =>
	run(["systemctl", "is-active", timer]).out.trim() === "active";
const addrOf = (nic: string) =>
	run(["ip", "-4", "-o", "addr", "show", "dev", nic]).out;

describe.skipIf(skipRealHost)("network stage", () => {
	let work = "";
	let originalInterfaces = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-net-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);

		sh(
			"DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ifupdown bridge-utils && systemctl enable networking.service",
		);
		originalInterfaces = sh(`cat ${INTERFACES}`);
		sh(
			`ip link add ${NIC} type dummy && ip link add neo-test1 type dummy && printf '\\nauto ${NIC}\\niface ${NIC} inet static\\n\\taddress 192.0.2.10/24\\n' >> ${INTERFACES} && ifup ${NIC}`,
		);
	}, 60 * 60_000);

	afterAll(() => {
		run([
			"systemctl",
			"stop",
			"neo-net-rollback.timer",
			"neo-net-rollback-budget.timer",
			"neo-net-apply.service",
		]);
		run(["bash", "-c", "ifdown br0; ip link del br0 type bridge"]);
		run([
			"bash",
			"-c",
			`ifdown ${NIC}; ip link del ${NIC}; ip link del neo-test1`,
		]);
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		removeNeo();
		run([
			"bash",
			"-c",
			`DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq ifupdown bridge-utils dhcpcd-base dnsmasq-base; systemctl disable neo-net-boot-rollback.service; rm -f /etc/systemd/system/neo-net-boot-rollback.service; systemctl daemon-reload; rm -rf /var/lib/neo-net /run/neo-net /usr/local/lib/neo /usr/local/sbin/neo-net-confirm`,
		]);
		if (originalInterfaces) {
			writeRemote(INTERFACES, originalInterfaces);
		}
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 600_000);

	/**
	 * Puts the host back after an ifupdown case that failed halfway: no rollback timer, no pending change, no br0, the old
	 * interfaces file, the NIC up again. Without it the next case starts on a bridge and a running installer ("br0 exists;
	 * left alone", no prompt) and reports a second failure for the first. A case that passed does not call it: the cases after
	 * it need the br0 a confirmed change leaves.
	 */
	const settleIfupdown = async (
		job: { done: Promise<unknown> },
		before: string,
	) => {
		run([
			"systemctl",
			"stop",
			"neo-net-rollback.timer",
			"neo-net-rollback-budget.timer",
			"neo-net-apply.service",
		]);
		// Ends the installer's wait too: it sees the rollback.
		run(["/usr/local/lib/neo/rollback.sh", "--pending"]);
		await job.done;
		run([
			"bash",
			"-c",
			"rm -rf /run/neo-net /var/lib/neo-net/pending; ifdown br0; ip link set br0 down; ip link delete br0 type bridge",
		]);
		writeRemote(INTERFACES, before);
		run([
			"bash",
			"-c",
			`ip -4 -o addr show dev ${NIC} | grep -q 192.0.2.10 || ifup ${NIC}`,
		]);
	};

	it("renders ifupdown static and dhcp exactly, other lines unchanged", () => {
		for (const name of ["static", "dhcp"]) {
			const r = render(
				"render-ifupdown.sh",
				fixture(`${name}.interfaces`),
				NIC,
				MAC,
			);
			expect(r.status, r.err).toBe(0);
			expect(r.out).toBe(fixture(`${name}.expected`));
		}
	});

	it("moves a plain inet6 auto stanza to br0 with the IPv4 one, in either order", () => {
		// Debian 13's own installer writes this file on a LAN with IPv6 (the card is called enp1s0 there).
		for (const name of [
			"debian13-inet6",
			"inet6-first",
			"inet6-first-gaps",
			"inet4-first-gaps",
		]) {
			const r = render(
				"render-ifupdown.sh",
				fixture(`${name}.interfaces`),
				"enp1s0",
				MAC,
			);
			expect(r.status, r.err).toBe(0);
			expect(r.out, name).toBe(fixture(`${name}.expected`));
		}
		// The two stanzas swapped: the same pieces, and br0's IPv6 stanza still comes after the IPv4 one (that one makes br0).
		const v4 = "auto enp1s0\niface enp1s0 inet dhcp\n";
		const v6 = "iface enp1s0 inet6 auto\n";
		const swapped = render("render-ifupdown.sh", v6 + v4, "enp1s0", MAC);
		expect(swapped.status, swapped.err).toBe(0);
		expect(swapped.out).not.toMatch(/enp1s0 inet6/);
		expect(swapped.out.indexOf("iface br0 inet6 auto")).toBeGreaterThan(
			swapped.out.indexOf("iface br0 inet dhcp"),
		);
		const normal = render("render-ifupdown.sh", v4 + v6, "enp1s0", MAC);
		expect(normal.status, normal.err).toBe(0);
		expect(normal.out).toContain("iface br0 inet6 auto\n");
		for (const out of [swapped.out, normal.out]) {
			expect(out).toContain("\tbridge_ports enp1s0\n");
			expect(out).not.toMatch(/^(auto|allow-hotplug) enp1s0/m);
		}
		// A card with an IPv4 stanza only keeps the old output: no IPv6 lines at all.
		const plain = render(
			"render-ifupdown.sh",
			fixture("dhcp.interfaces"),
			NIC,
			MAC,
		);
		expect(plain.out).not.toContain("inet6");
		// inet6 manual (no options) moves as it is.
		const manual = render(
			"render-ifupdown.sh",
			`${v4}iface enp1s0 inet6 manual\n`,
			"enp1s0",
			MAC,
		);
		expect(manual.status, manual.err).toBe(0);
		expect(manual.out).toContain("iface br0 inet6 manual\n");
	});

	it("renders the NetworkManager commands", () => {
		const r = render("render-nm.sh", "", NIC, MAC, "auto");
		expect(r.status, r.err).toBe(0);
		expect(r.out).toBe(fixture("nm-dhcp.expected"));
		const manual = render(
			"render-nm.sh",
			"",
			NIC,
			MAC,
			"manual",
			"192.0.2.10/24",
			"192.0.2.1",
			"192.0.2.1,192.0.2.2",
		);
		expect(manual.status, manual.err).toBe(0);
		expect(manual.out).toBe(fixture("nm-static.expected"));
	});

	it("the renderers refuse what they cannot move, and hostile arguments", () => {
		const refuse = (input: string, pattern: RegExp) => {
			const r = render("render-ifupdown.sh", input, NIC, MAC);
			expect(r.status, input).toBe(3);
			expect(r.err).toMatch(pattern);
		};
		refuse(
			"auto neo-test0\niface neo-test0 inet static\n\taddress 1.2.3.4/24\n\tpost-up touch /x\n",
			/post-up/,
		);
		refuse("iface neo-test0 inet manual\n", /manual/);
		const v4 = "iface neo-test0 inet dhcp\n";
		// What it does not move: a DHCPv6 client, a fixed IPv6 address, options it does not know, a stanza twice.
		refuse(`${v4}iface neo-test0 inet6 dhcp\n`, /inet6 dhcp/);
		refuse(
			`${v4}iface neo-test0 inet6 static\n\taddress 2001:db8::10/64\n`,
			/inet6 static/,
		);
		refuse(`${v4}iface neo-test0 inet6 6to4\n`, /6to4/);
		refuse(`${v4}iface neo-test0 inet6 auto\n\tdhcp 1\n`, /option "dhcp"/);
		refuse(
			`${v4}iface neo-test0 inet6 auto\n\trequest_prefix 1\n`,
			/request_prefix/,
		);
		refuse(`${v4}iface neo-test0 inet6 auto\n\tpost-up touch /x\n`, /post-up/);
		refuse(
			`${v4}iface neo-test0 inet6 auto\n\tprivext 5\n`,
			/privext.*0, 1 or 2/,
		);
		refuse(
			`${v4}iface neo-test0 inet6 auto\n\taccept_ra\n`,
			/accept_ra.*0, 1 or 2/,
		);
		refuse(`${v4}iface neo-test0 inet6 manual\n\taccept_ra 0\n`, /manual/);
		refuse(
			`${v4}iface neo-test0 inet6 auto\niface neo-test0 inet6 auto\n`,
			/more than one inet6/,
		);
		refuse("iface neo-test0 inet6 auto\n", /no "iface neo-test0/);
		refuse("auto lo\niface lo inet loopback\n", /no "iface neo-test0/);
		for (const bad of ["a b", "-x; rm", "x".repeat(16), "../x", ""]) {
			expect(render("render-ifupdown.sh", "", bad, MAC).status, bad).toBe(2);
			expect(render("render-nm.sh", "", bad, MAC, "auto").status, bad).toBe(2);
		}
		expect(
			render("render-ifupdown.sh", "", NIC, "01:00:5e:00:00:01x").status,
		).toBe(2);
		expect(
			render("render-nm.sh", "", NIC, MAC, "manual", "1.2.3.4/24; reboot")
				.status,
		).toBe(2);
	});

	it(
		"unsupported setup dies before any change",
		() => {
			const before = sh(`cat ${INTERFACES}`);
			// The container's eth0 is a virtual device with no stanza; neo-test1 is allowed as a dummy but has no stanza.
			for (const args of [
				[],
				["--nic", "eth0"],
				["--nic", "neo-test1"],
				["--nic", "lo"],
			]) {
				const r = installNet(...args, "--confirm-seconds", "20");
				expect(r.status, args.join(" ")).not.toBe(0);
				expect(r.err, args.join(" ")).toMatch(/unsupported network setup for /);
				expect(r.err).toContain("--skip-bridge");
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				expect(exists("/sys/class/net/br0")).toBe(false);
			}
			const noStanza = installNet(
				"--nic",
				"neo-test1",
				"--confirm-seconds",
				"20",
			);
			expect(noStanza.err).toContain(
				'has no "iface neo-test1 inet dhcp|static" stanza',
			);
		},
		30 * 60_000,
	);

	it(
		"--skip-bridge skips the stage",
		() => {
			const r = installNet("--skip-bridge");
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain(
				"bridge skipped (--skip-bridge): VMs use NAT only until br0 exists",
			);
			expect(exists("/sys/class/net/br0")).toBe(false);
			expect(r.out).toContain("no br0: VMs can use NAT only");
		},
		30 * 60_000,
	);

	it("rejects bad --confirm-seconds and --nic values", () => {
		for (const args of [
			["--confirm-seconds", "5"],
			["--confirm-seconds", "x"],
			["--nic", "a;b"],
			["--nic", "-x y"],
		]) {
			const r = run([
				"bash",
				`${SCRIPTS}/install.sh`,
				"--yes",
				"--allow-tcg",
				...args,
			]);
			expect(r.status, args.join(" ")).not.toBe(0);
			expect(r.err).toMatch(/--confirm-seconds|--nic/);
		}
	});

	it(
		"an unconfirmed change rolls back, even with --yes; a first install shows the recovery code before the change",
		async () => {
			// A first install: stage 55 makes the key and the code, stage 70 may cut the ssh session.
			removeNeo();
			const before = sh(`cat ${INTERFACES}`);
			const mac = sh(`cat /sys/class/net/${NIC}/address`).trim();
			const r = await installNetBackground(
				"--nic",
				NIC,
				"--confirm-seconds",
				"20",
			).done;
			expect(r.status, r.out + r.err).not.toBe(0);
			expect(r.out + r.err).toContain(
				"Network change applied. Within 20 s open a NEW ssh session",
			);
			// The code is on screen before the change and again at the end; a root-only copy outlives the session.
			const code = /([0-9a-f]{8}-){7}[0-9a-f]{8}/.exec(r.out)?.[0] ?? "";
			expect(code).not.toBe("");
			expect(r.out.split(code)).toHaveLength(3);
			expect(r.out.indexOf("RECOVERY CODE")).toBeLessThan(
				r.out.indexOf("Network change applied"),
			);
			expect(r.out).toContain("sudo cat /root/neo-recovery-code.txt");
			expect(sh("stat -c '%a %U' /root/neo-recovery-code.txt").trim()).toBe(
				"600 root",
			);
			expect(sh("cat /root/neo-recovery-code.txt")).toContain(code);
			expect(exists("/var/lib/neo-net/pending")).toBe(false);
			expect(r.err).toMatch(/rolled back/);
			expect(exists("/sys/class/net/br0")).toBe(false);
			expect(addrOf(NIC)).toContain("192.0.2.10/24");
			expect(sh(`cat ${INTERFACES}`)).toBe(before);
			expect(sh(`cat /sys/class/net/${NIC}/address`).trim()).toBe(mac);
			const backups = sh("ls /var/lib/neo-net").trim().split("\n");
			const backup = backups.filter((n) => n.startsWith("backup-")).pop();
			expect(sh(`cat /var/lib/neo-net/${backup}/interfaces`)).toBe(before);
			expect(
				run(["systemctl", "is-active", "neo-net-rollback.timer"]).out.trim(),
			).not.toBe("active");
		},
		30 * 60_000,
	);

	it(
		"a reboot during the confirmation window restores the old configuration",
		async () => {
			const before = sh(`cat ${INTERFACES}`);
			const job = installNetBackground("--nic", NIC, "--confirm-seconds", "60");
			let passed = false;
			try {
				await bridgeIsUp(job);
				expect(sh(`cat ${INTERFACES}`)).not.toBe(before);
				expect(exists("/var/lib/neo-net/pending")).toBe(true);
				// The window starts when br0 is up: the marker's end time and the timer were set again by apply.sh.
				const end = Number(sh("sed -n 2p /var/lib/neo-net/pending").trim());
				const now = Number(sh("date +%s").trim());
				expect(end - now).toBeGreaterThan(0);
				expect(end - now).toBeLessThanOrEqual(60);
				expect(
					run(["systemctl", "is-active", "neo-net-rollback.timer"]).out.trim(),
				).toBe("active");
				// The window is armed again (the apply phase's timer, window + 300 s, would have far more left) and the
				// apply phase's timer is gone.
				const left = timerLeft("neo-net-rollback.timer");
				expect(left).toBeGreaterThan(0);
				expect(left).toBeLessThanOrEqual(61);
				expect(timerActive("neo-net-rollback-budget.timer")).toBe(false);
				expect(
					run([
						"systemctl",
						"is-enabled",
						"neo-net-boot-rollback.service",
					]).out.trim(),
				).toBe("enabled");
				// What a power cycle does: the transient timer and /run are gone, the marker on disk stays.
				sh(
					"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer; rm -rf /run/neo-net /run/network/ifstate*",
				);
				expect(exists("/var/lib/neo-net/pending")).toBe(true);
				const boot = run([
					"systemctl",
					"start",
					"neo-net-boot-rollback.service",
				]);
				expect(boot.status, boot.err).toBe(0);
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				expect(exists("/sys/class/net/br0")).toBe(false);
				// networking.service would now bring the NIC up from the restored file.
				sh(`ifup ${NIC}`);
				expect(addrOf(NIC)).toContain("192.0.2.10/24");
				// Without the marker the boot unit does nothing.
				const idle = run([
					"systemctl",
					"start",
					"neo-net-boot-rollback.service",
				]);
				expect(idle.status, idle.err).toBe(0);
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				expect(r.err).toMatch(/rolled back/);
				passed = true;
			} finally {
				if (!passed) await settleIfupdown(job, before);
			}
		},
		40 * 60_000,
	);

	/**
	 * What Debian's installer writes on a LAN with IPv6: the card also has `iface NIC inet6 auto`. The card is taken down and up
	 * again with both stanzas, so that it has its IPv4 address and an IPv6 link-local address, as such a host has.
	 */
	const withInet6 = () => {
		const plain = sh(`cat ${INTERFACES}`);
		sh(`ifdown ${NIC}`);
		// A host that has just booted: the cases before this one simulate a reboot without one, and leave the card with the mode
		// that bridge-utils set (the boot-time rollback does not touch the card: a real boot has reset it).
		sh(`ip link set dev ${NIC} down; ip link set dev ${NIC} addrgenmode eui64`);
		writeRemote(
			INTERFACES,
			`${plain}\n# This is an autoconfigured IPv6 interface\niface ${NIC} inet6 auto\n`,
		);
		sh(`ifup ${NIC}`);
		return plain;
	};
	const v6addrs = (nic: string, scope = "") =>
		run([
			"ip",
			"-6",
			"-o",
			"addr",
			"show",
			"dev",
			nic,
			...(scope ? ["scope", scope] : []),
		]).out.trim();
	const sysctlOf = (path: string) =>
		sh(`cat /proc/sys/net/ipv6/conf/${path}`).trim();
	const addrgenmodeOf = (nic: string) =>
		sh(`ip -d -o link show ${nic} | grep -o 'addrgenmode [a-z_0-9]*'`)
			.trim()
			.replace("addrgenmode ", "");

	it(
		"a card with an IPv4 and an IPv6 stanza moves both to br0, takes no address itself, and an unconfirmed change brings the file back byte for byte",
		async () => {
			const plain = withInet6();
			const before = sh(`cat ${INTERFACES}`);
			let job: ReturnType<typeof installNetBackground> | undefined;
			let passed = false;
			try {
				expect(v6addrs(NIC, "link")).not.toBe("");
				expect(addrgenmodeOf(NIC)).toBe("eui64");
				job = installNetBackground("--nic", NIC, "--confirm-seconds", "60");
				await bridgeIsUp(job);
				const now = sh(`cat ${INTERFACES}`);
				expect(now).toContain("iface br0 inet6 auto\n");
				expect(now).toContain(`iface ${NIC} inet manual\n`);
				expect(now).not.toMatch(new RegExp(`^iface ${NIC} inet6`, "m"));
				// The card is a port of br0 and has no address at all, neither IPv4 nor IPv6; br0 has both kinds.
				expect(sh(`readlink /sys/class/net/${NIC}/master`).trim()).toMatch(
					/br0$/,
				);
				expect(run(["ip", "-o", "addr", "show", "dev", NIC]).out.trim()).toBe(
					"",
				);
				expect(addrgenmodeOf(NIC)).toBe("none");
				expect(addrOf("br0")).toContain("192.0.2.10/24");
				expect(v6addrs("br0", "link")).toContain("fe80::");
				// ifupdown's inet6 auto on br0: it accepts router advertisements (also with forwarding on) and autoconfigures.
				expect(sysctlOf("br0/accept_ra")).toBe("2");
				expect(sysctlOf("br0/autoconf")).toBe("1");
				// This LAN has no IPv6 router: `ifup br0` (its own unit) must still have ended quickly, not after a wait for an
				// address that never comes.
				const ifupUs = (property: string) =>
					Number(
						sh(
							`systemctl show neo-net-ifup.service -p ${property} --value`,
						).trim(),
					);
				const ifupSeconds =
					(ifupUs("ExecMainExitTimestampMonotonic") -
						ifupUs("ExecMainStartTimestampMonotonic")) /
					1e6;
				expect(ifupSeconds).toBeGreaterThanOrEqual(0);
				expect(ifupSeconds).toBeLessThan(20);
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				expect(r.err).toMatch(/rolled back/);
				// Back byte for byte, and in the backup too.
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				const backup = sh("ls /var/lib/neo-net")
					.trim()
					.split("\n")
					.filter((n) => n.startsWith("backup-"))
					.pop();
				expect(sh(`cat /var/lib/neo-net/${backup}/interfaces`)).toBe(before);
				expect(exists("/sys/class/net/br0")).toBe(false);
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				expect(addrOf(NIC)).toContain("192.0.2.10/24");
				// The card has its IPv6 again (a link-local address at least), and no leftover of the bridge.
				expect(addrgenmodeOf(NIC)).toBe("eui64");
				expect(v6addrs(NIC, "link")).not.toBe("");
				passed = true;
			} finally {
				if (!passed && job) await settleIfupdown(job, before);
				sh(`ifdown ${NIC} || true`);
				writeRemote(INTERFACES, plain);
				sh(`ifup ${NIC}`);
			}
		},
		40 * 60_000,
	);

	/** What rollback.sh needs when it is run by hand: a backup folder with its meta and interfaces, and the pending marker. */
	const rollbackNow = (meta: string, interfaces: string) => {
		const dir = "/var/lib/neo-net/backup-by-hand";
		sh(`install -d -m 0700 /var/lib/neo-net ${dir}`);
		writeRemote(`${dir}/meta`, meta);
		writeRemote(`${dir}/interfaces`, interfaces);
		writeRemote("/var/lib/neo-net/pending", `${dir}\n9999999999\n`);
		const r = run(["bash", `${SCRIPTS}/net/rollback.sh`, dir]);
		sh(`rm -rf ${dir} /var/lib/neo-net/pending`);
		return r;
	};
	const linkFlags = (nic: string) =>
		(/<([^>]*)>/.exec(sh(`ip -o link show ${nic}`))?.[1] ?? "").split(",");

	it(
		"a rollback never leaves the card down: not when apply.sh failed before `ifdown NIC` (ifupdown still lists the card), and not when the mode differs while the state is stale",
		() => {
			const plain = withInet6();
			const current = sh(`cat ${INTERFACES}`);
			const meta = (mode: string) =>
				`HAD_IPV4=yes\nSTACK=ifupdown\nNIC=${NIC}\nNIC_ADDRGENMODE=${mode}\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\n`;
			try {
				// apply.sh died at or before `ifdown NIC`: the card is as it was (up, listed as configured, mode eui64), and `ifup`
				// of a listed card does nothing, so a card that the rollback took down would have stayed down.
				const first = rollbackNow(meta("eui64"), current);
				expect(first.status, first.err).toBe(0);
				expect(linkFlags(NIC)).toContain("UP");
				expect(addrOf(NIC)).toContain("192.0.2.10/24");
				expect(v6addrs(NIC, "link")).not.toBe("");
				// The mode is another one than the saved one while ifupdown's state still lists the card: the state is cleared, the
				// mode goes back, the card comes up with both families.
				sh(`ip link set dev ${NIC} addrgenmode none`);
				const second = rollbackNow(meta("eui64"), current);
				expect(second.status, second.err).toBe(0);
				expect(linkFlags(NIC)).toContain("UP");
				expect(addrOf(NIC)).toContain("192.0.2.10/24");
				expect(addrgenmodeOf(NIC)).toBe("eui64");
				expect(v6addrs(NIC, "link")).not.toBe("");
			} finally {
				sh(`ifdown --force ${NIC} || true`);
				writeRemote(INTERFACES, plain);
				sh(`ifup ${NIC}`);
			}
		},
		10 * 60_000,
	);

	it(
		"a file of /etc/network/interfaces.d that names the card is refused before any change",
		() => {
			const extra = "/etc/network/interfaces.d/neo-test-extra";
			const before = sh(`cat ${INTERFACES}`);
			writeRemote(
				extra,
				`iface ${NIC} inet6 static\n\taddress 2001:db8::10/64\n`,
			);
			try {
				const r = installNet("--nic", NIC, "--confirm-seconds", "20");
				expect(r.status, r.out).not.toBe(0);
				expect(r.err).toContain(`${extra} configures ${NIC} too`);
				expect(r.err).toContain("unsupported network setup for");
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				expect(exists("/sys/class/net/br0")).toBe(false);
			} finally {
				sh(`rm -f ${extra}`);
			}
		},
		30 * 60_000,
	);

	// Debian's own file: `inet dhcp` and `inet6 auto`, on dhcpcd (Debian 13's DHCP client; ifupdown starts it without -4, so it
	// also handles IPv6 on the card, and the kernel autoconfigures next to it). The "LAN" is a veth pair: the card, and a peer
	// with dnsmasq that leases IPv4 and sends router advertisements.
	it(
		"a card with inet dhcp and inet6 auto on dhcpcd: br0 has the lease and the router's addresses, the card has nothing, and the rollback gives the card both back",
		async () => {
			const dh = "neo-dh0";
			const peer = "neo-dh1";
			const pidFile = "/var/tmp/neo-dh-dnsmasq.pid";
			sh(
				"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends dhcpcd-base dnsmasq-base",
			);
			// dhcpcd would write the DNS settings of the lease into the container's resolv.conf.
			const resolv = sh("cat /etc/resolv.conf");
			const dhcpcdConf = sh("cat /etc/dhcpcd.conf");
			const plain = sh(`cat ${INTERFACES}`);
			let job: ReturnType<typeof installNetBackground> | undefined;
			let before = plain;
			let passed = false;
			try {
				writeRemote("/etc/dhcpcd.conf", `${dhcpcdConf}\nnohook resolv.conf\n`);
				sh(
					`ip link add ${dh} type veth peer name ${peer} && ip link set ${peer} up && ip addr add 198.51.100.1/24 dev ${peer} && ip addr add 2001:db8:1::1/64 dev ${peer}`,
				);
				sh(
					`dnsmasq --conf-file=/dev/null --interface=${peer} --bind-interfaces --except-interface=lo --port=0 --dhcp-range=198.51.100.50,198.51.100.60,12h --dhcp-option=3 --dhcp-option=6 --dhcp-range=::,constructor:${peer},ra-only --enable-ra --pid-file=${pidFile} --dhcp-leasefile=/var/tmp/neo-dh-leases`,
				);
				writeRemote(
					INTERFACES,
					`${plain}\nallow-hotplug ${dh}\niface ${dh} inet dhcp\n# This is an autoconfigured IPv6 interface\niface ${dh} inet6 auto\n`,
				);
				before = sh(`cat ${INTERFACES}`);
				sh(`ifup ${dh}`);
				await until(
					"the card's lease and router address",
					() =>
						addrOf(dh).includes("198.51.100.") &&
						v6addrs(dh, "global").includes("2001:db8:1:"),
					90_000,
				);
				const modeBefore = addrgenmodeOf(dh);
				job = installNetBackground("--nic", dh, "--confirm-seconds", "60");
				await bridgeIsUp(job);
				// br0 has the lease (dhcpcd serves br0, in a unit that outlives the apply unit) and, once the router answered br0's
				// solicitation, its addresses; the card has no address and no route of its own.
				expect(addrOf("br0")).toMatch(/198\.51\.100\.\d+\/24/);
				expect(
					run(["bash", `${SCRIPTS}/net/br0-dhcp.sh`, "client-persistent"])
						.status,
				).toBe(0);
				await until(
					"a global IPv6 address on br0",
					() => v6addrs("br0", "global").includes("2001:db8:1:"),
					90_000,
				);
				expect(run(["ip", "-o", "addr", "show", "dev", dh]).out.trim()).toBe(
					"",
				);
				expect(sh("ip -4 route show")).not.toContain(`dev ${dh}`);
				expect(sh("ip -6 route show")).not.toContain(`dev ${dh}`);
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				expect(r.err).toMatch(/rolled back/);
				expect(sh(`cat ${INTERFACES}`)).toBe(before);
				expect(exists("/sys/class/net/br0")).toBe(false);
				// dhcpcd sets addrgenmode none itself (it makes its own link-local address): the card has the mode it had before.
				expect(addrgenmodeOf(dh)).toBe(modeBefore);
				// dhcpcd on the card again: the lease and the router's address.
				await until(
					"the card's addresses after the rollback",
					() =>
						addrOf(dh).includes("198.51.100.") &&
						v6addrs(dh, "global").includes("2001:db8:1:"),
					90_000,
				);
				passed = true;
			} finally {
				if (!passed && job) await settleIfupdown(job, before);
				sh(`ifdown ${dh} || true`);
				writeRemote(INTERFACES, plain);
				sh(
					`kill "$(cat ${pidFile})" || true; pkill dhcpcd || true; ip link del ${dh} || true; rm -f ${pidFile} /var/tmp/neo-dh-leases`,
				);
				writeRemote("/etc/dhcpcd.conf", dhcpcdConf);
				writeRemote("/etc/resolv.conf", resolv);
			}
		},
		40 * 60_000,
	);

	it(
		"a re-run while a change waits for confirmation does not finish; a confirmed change keeps br0",
		async () => {
			const mac = sh(`cat /sys/class/net/${NIC}/address`).trim();
			// The card has its IPv6 stanza here too: what verify.sh and the installer's own checks see is the bridge that
			// Debian's default file leads to.
			withInet6();
			const before = sh(`cat ${INTERFACES}`);
			// The window must outlast the full verify.sh below (about a minute and a half on a 4-core runner, 90 s here
			// was over before the confirmation and the change was rolled back); the test confirms, so it never runs out.
			const job = installNetBackground(
				"--nic",
				NIC,
				"--confirm-seconds",
				"300",
			);
			let passed = false;
			try {
				await bridgeIsUp(job);
				// The owner re-runs the installer instead of confirming: it reports the pending state, changes nothing.
				const again = installNet("--nic", NIC, "--confirm-seconds", "300");
				expect(again.status, again.out).not.toBe(0);
				expect(again.err).toMatch(
					/a bridge change is waiting for confirmation \(\d+ s left/,
				);
				expect(again.out).not.toContain("br0 exists; left alone");
				expect(
					sh("grep -c '^NEO_BRIDGE=' /etc/neo/neo.env || true").trim(),
				).toBe("0");
				const stillPending = run(["bash", `${SCRIPTS}/verify.sh`]);
				expect(stillPending.status).not.toBe(0);
				expect(stillPending.out).toContain(
					"no bridge change is waiting for confirmation",
				);
				const confirm = run(["/usr/local/sbin/neo-net-confirm"]);
				expect(confirm.status, confirm.err).toBe(0);
				expect(confirm.out.trim()).toBe("confirmed");
				const r = await job.done;
				expect(r.status, r.out + r.err).toBe(0);
				expect(r.out).toContain("br0 confirmed");
				expect(addrOf("br0")).toContain("192.0.2.10/24");
				expect(sh("cat /sys/class/net/br0/address").trim()).toBe(mac);
				expect(sh(`readlink /sys/class/net/${NIC}/master`).trim()).toMatch(
					/br0$/,
				);
				expect(
					run(["systemctl", "is-active", "neo-net-rollback.timer"]).out.trim(),
				).not.toBe("active");
				expect(sh("grep '^NEO_BRIDGE=' /etc/neo/neo.env").trim()).toBe(
					"NEO_BRIDGE=br0",
				);
				expect(r.out).toMatch(/PASS {2}br0 has the MAC of its single port/);
				// The card had an inet6 stanza: br0 has the IPv6 side, the card (a port) has no address of its own.
				expect(sh(`cat ${INTERFACES}`)).toContain("iface br0 inet6 auto\n");
				expect(run(["ip", "-o", "addr", "show", "dev", NIC]).out.trim()).toBe(
					"",
				);
				expect(v6addrs("br0", "link")).toContain("fe80::");
				expect(addrgenmodeOf(NIC)).toBe("none");
				passed = true;
			} finally {
				if (!passed) await settleIfupdown(job, before);
			}
		},
		40 * 60_000,
	);

	it("neo-net-confirm needs root", () => {
		const r = run(["/usr/local/sbin/neo-net-confirm"], "user");
		expect(r.status).toBe(2);
		expect(r.err).toContain("must run as root");
	});

	it("neo-net-confirm says so when nothing is waiting", () => {
		sh("rm -rf /run/neo-net");
		const r = run(["/usr/local/sbin/neo-net-confirm"]);
		expect(r.status).toBe(1);
		expect(r.err).toContain("no bridge change is waiting for confirmation");
	});

	it("neo-net-confirm waits for a change that is still being applied, and confirms once it is", () => {
		const fake = "/var/lib/neo-net/backup-fake";
		sh(
			`rm -rf /run/neo-net ${fake}; install -d -m 0700 ${fake}; printf '%s\\n%s\\n' ${fake} $(($(date +%s) + 120)) > /var/lib/neo-net/pending`,
		);
		try {
			// What apply.sh is while br0 is not up yet: the unit runs, the `applied` marker is not there.
			sh(
				`systemd-run --quiet --unit=neo-net-apply --collect bash -c 'sleep 5; touch ${fake}/applied'`,
			);
			const started = Date.now();
			const r = run(["/usr/local/sbin/neo-net-confirm"]);
			expect(r.status, r.err).toBe(0);
			expect(r.out.trim()).toBe("confirmed");
			// Not at once: it waited for the unit.
			expect(Date.now() - started).toBeGreaterThan(3000);
			expect(exists(`${fake}/applied`)).toBe(true);
			// It said that it waits (a silent wait looks like a hang in a new ssh session).
			expect(r.err).toContain("waiting for the bridge to come up");
		} finally {
			sh(
				`systemctl stop neo-net-apply.service neo-net-rollback.timer neo-net-rollback-budget.timer 2>/dev/null; rm -rf /run/neo-net /var/lib/neo-net/pending ${fake}`,
			);
		}
	}, 60_000);

	it("neo-net-confirm refuses a change whose apply unit ended without a marker, and leaves the rollback timer armed", () => {
		const fake = "/var/lib/neo-net/backup-fake";
		sh(
			`rm -rf /run/neo-net ${fake}; install -d -m 0700 ${fake}; printf '%s\\n%s\\n' ${fake} $(($(date +%s) + 120)) > /var/lib/neo-net/pending`,
		);
		try {
			// A rollback timer as the installer arms it, and no apply unit at all: it died without `applied`.
			sh(
				"systemctl stop neo-net-apply.service neo-net-rollback.timer neo-net-rollback-budget.timer 2>/dev/null; systemctl reset-failed neo-net-apply.service neo-net-rollback.service neo-net-rollback-budget.service 2>/dev/null; systemd-run --quiet --unit=neo-net-rollback-budget --on-active=600s --collect /bin/true",
			);
			const r = run(["/usr/local/sbin/neo-net-confirm"]);
			expect(r.status, r.out).toBe(1);
			expect(r.out.trim()).not.toBe("confirmed");
			expect(r.err).toContain("did not finish");
			expect(r.err).toMatch(/old network configuration comes back in about/);
			expect(exists("/var/lib/neo-net/pending")).toBe(true);
			expect(exists("/run/neo-net/confirmed")).toBe(false);
			expect(
				run([
					"systemctl",
					"is-active",
					"neo-net-rollback-budget.timer",
				]).out.trim(),
			).toBe("active");
		} finally {
			sh(
				`systemctl stop neo-net-apply.service neo-net-rollback.timer neo-net-rollback-budget.timer 2>/dev/null; rm -rf /run/neo-net /var/lib/neo-net/pending ${fake}`,
			);
		}
	}, 60_000);

	it(
		"a second run leaves an existing br0 alone",
		() => {
			const before = sh(
				`cat ${INTERFACES}; cat /sys/class/net/br0/address; ip -4 -o addr show dev br0`,
			);
			const r = installNet("--nic", NIC, "--confirm-seconds", "20");
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("br0 exists; left alone");
			expect(r.out).not.toContain("Network change applied");
			expect(
				sh(
					`cat ${INTERFACES}; cat /sys/class/net/br0/address; ip -4 -o addr show dev br0`,
				),
			).toBe(before);
		},
		30 * 60_000,
	);

	it("uninstall leaves br0 and says how to restore", () => {
		const r = run(["bash", "/opt/neo/uninstall.sh"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("the bridge br0");
		expect(exists("/sys/class/net/br0/bridge")).toBe(true);
	}, 120_000);
});

// The NetworkManager path (2c.9, phase 2 finding M-3). Run it on the second host, where the packages can come and go:
//   NEO_DEV_TARGET_NAME=neo-dev-c2 NEO_DEV_TARGET_SSH_PORT=2252 pnpm test:real tests/integration-real/network.test.ts -t "network stage on NetworkManager"
// NetworkManager gets a conf.d file that leaves eth0 (the container's only way out) and the libvirt/Docker bridges
// alone, and one end of a `veth` pair as its NIC (a bridge port profile needs an ethernet device: a `dummy` one is
// refused by NetworkManager) with a static profile. Not verified here: a physical NIC, a DHCP lease on the
// bridge, an ssh session riding through the change (the NUC runbook, section 5).
const NM_NIC = "neo-nm0";
const NM_PROFILE = "neo-nm0";
const NM_CONF = "/etc/NetworkManager/conf.d/00-neo-test.conf";
const NM_KEYFILES = "/etc/NetworkManager/system-connections";

const nmcli = (...args: string[]) => run(["nmcli", ...args]);
const nmValue = (field: string, profile = NM_PROFILE) =>
	sh(`nmcli -t -g ${field} connection show ${profile}`).trim();
const nmActive = () =>
	sh("nmcli -t -f NAME,DEVICE,STATE connection show --active").trim();

describe.skipIf(skipRealHost)("network stage on NetworkManager", () => {
	let work = "";
	let nicMac = "";

	const waitForProfile = () =>
		until(
			"the profile to be connected",
			() =>
				nmcli("-t", "-f", "DEVICE,STATE", "device").out.includes(
					`${NM_NIC}:connected`,
				),
			60_000,
		);

	/** The profile as the test started it: one address, nothing else, autoconnect on, active. */
	const resetProfile = async () => {
		run(["nmcli", "connection", "delete", "br0-port"]);
		run(["nmcli", "connection", "delete", "br0"]);
		run(["bash", "-c", "ip link set br0 down; ip link delete br0 type bridge"]);
		sh(
			`nmcli connection modify ${NM_PROFILE} connection.autoconnect yes ipv4.addresses 192.0.2.50/24 ipv4.routes '' ipv4.dns-search ''`,
		);
		sh(`nmcli connection up ${NM_PROFILE}`);
		await waitForProfile();
	};

	const cleanState = () =>
		run([
			"bash",
			"-c",
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer neo-net-apply.service; rm -rf /var/lib/neo-net /run/neo-net",
		]);

	/**
	 * Ends a case that started the installer, passed or failed: waits for the installer to finish (it ends by itself at the
	 * end of its window), then puts the state and the profile back. A case that failed halfway must not leave br0 or a running
	 * installer to the next one: that one would then report "br0 exists; left alone" and never print its prompt.
	 */
	const settle = async (job: { done: Promise<unknown> }) => {
		await job.done;
		cleanState();
		await resetProfile();
	};

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-nm-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		sh(
			"DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends network-manager",
		);
		// Before NetworkManager starts: the container's own NIC and the bridges other software makes are not its business.
		sh(
			`mkdir -p /etc/NetworkManager/conf.d && printf '[keyfile]\\nunmanaged-devices=interface-name:eth0;interface-name:virbr*;interface-name:docker*\\n\\n[device-neo-test]\\nmatch-device=interface-name:${NM_NIC}\\nmanaged=1\\n' > ${NM_CONF}`,
		);
		sh("systemctl enable --now NetworkManager.service");
		await until(
			"NetworkManager",
			() => nmcli("general", "status").status === 0,
			60_000,
		);
		sh(
			`ip link add ${NM_NIC} type veth peer name ${NM_NIC}p && ip link set ${NM_NIC}p up`,
		);
		sh(
			`nmcli connection add type ethernet ifname ${NM_NIC} con-name ${NM_PROFILE} ipv4.method manual ipv4.addresses 192.0.2.50/24 ipv6.method ignore`,
		);
		sh(`nmcli connection up ${NM_PROFILE}`);
		await waitForProfile();
		nicMac = sh(`cat /sys/class/net/${NM_NIC}/address`).trim();
		// The container's eth0 must still have its address, or nothing below can be trusted.
		expect(addrOf("eth0")).toContain("inet ");
	}, 60 * 60_000);

	afterAll(() => {
		cleanState();
		run(["nmcli", "connection", "delete", "br0-port"]);
		run(["nmcli", "connection", "delete", "br0"]);
		run(["bash", "-c", "ip link set br0 down; ip link delete br0 type bridge"]);
		run(["nmcli", "connection", "delete", NM_PROFILE]);
		run(["ip", "link", "delete", NM_NIC]);
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		removeNeo();
		run([
			"bash",
			"-c",
			`systemctl disable --now NetworkManager.service; DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq network-manager; rm -f ${NM_CONF}; systemctl disable neo-net-boot-rollback.service; rm -f /etc/systemd/system/neo-net-boot-rollback.service; systemctl daemon-reload; rm -rf /var/lib/neo-net /run/neo-net /usr/local/lib/neo /usr/local/sbin/neo-net-confirm`,
		]);
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 600_000);

	it(
		"refuses a profile with a second address, a route or a search list, names the exact commands, and changes nothing",
		async () => {
			const uuid = nmValue("connection.uuid");
			const cases: Array<{ setup: string; expect: string[] }> = [
				{
					setup: `nmcli connection modify ${NM_PROFILE} +ipv4.addresses 192.0.2.51/24`,
					expect: [
						"2 IPv4 addresses",
						`nmcli connection modify uuid ${uuid} -ipv4.addresses 192.0.2.51/24`,
					],
				},
				{
					setup: `nmcli connection modify ${NM_PROFILE} -ipv4.addresses 192.0.2.51/24 +ipv4.routes '198.51.100.0/24 192.0.2.254'`,
					expect: [
						"extra IPv4 routes",
						`nmcli connection modify uuid ${uuid} ipv4.routes`,
					],
				},
				{
					setup: `nmcli connection modify ${NM_PROFILE} ipv4.routes '' ipv4.dns-search lab.example`,
					expect: [
						"DNS search list (lab.example)",
						`nmcli connection modify uuid ${uuid} ipv4.dns-search`,
					],
				},
			];
			try {
				for (const c of cases) {
					sh(c.setup);
					sh(`nmcli connection up ${NM_PROFILE}`);
					await waitForProfile();
					const r = installNet("--nic", NM_NIC, "--confirm-seconds", "20");
					expect(r.status, c.setup).not.toBe(0);
					expect(r.err, c.setup).toMatch(/unsupported network setup for /);
					for (const text of c.expect) expect(r.err, c.setup).toContain(text);
					expect(r.err).toContain("--skip-bridge");
					// Nothing was touched: no bridge, the profile still on, still autoconnecting, no pending marker.
					expect(exists("/sys/class/net/br0")).toBe(false);
					expect(nmValue("connection.autoconnect")).toBe("yes");
					expect(nmActive()).toContain(`${NM_PROFILE}:${NM_NIC}:activated`);
					expect(exists("/var/lib/neo-net/pending")).toBe(false);
				}
			} finally {
				// A case that fails halfway must not leave its extra address or route to the next one.
				await resetProfile();
			}
		},
		60 * 60_000,
	);

	it(
		"an unconfirmed change rolls back: the old profile is active again, autoconnects again, and br0 is gone",
		async () => {
			cleanState();
			const job = installNetBackground(
				"--nic",
				NM_NIC,
				"--confirm-seconds",
				"20",
			);
			try {
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				expect(r.out + r.err).toContain("Network change applied");
				expect(r.err).toMatch(/rolled back/);
				expect(exists("/sys/class/net/br0")).toBe(false);
				expect(nmValue("connection.autoconnect")).toBe("yes");
				await waitForProfile();
				expect(nmActive()).toContain(`${NM_PROFILE}:${NM_NIC}:activated`);
				expect(addrOf(NM_NIC)).toContain("192.0.2.50/24");
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				// The saved facts the rollback used: the profile's UUID and its autoconnect value.
				const backup = sh("ls -d /var/lib/neo-net/backup-*")
					.trim()
					.split("\n")
					.pop();
				const meta = sh(`cat ${backup}/meta`);
				expect(meta).toContain(`PROFILE_UUID=${nmValue("connection.uuid")}`);
				expect(meta).toContain("PROFILE_AUTOCONNECT=yes");
			} finally {
				await settle(job);
			}
		},
		60 * 60_000,
	);

	it(
		"a reboot during the window: the boot unit removes br0's files and lets the old profile autoconnect again",
		async () => {
			cleanState();
			const job = installNetBackground(
				"--nic",
				NM_NIC,
				"--confirm-seconds",
				"60",
			);
			try {
				await bridgeIsUp(job);
				// While the change waits: the bridge and its port are up and the old profile will not win a reboot.
				expect(nmActive()).toContain(`br0:br0:activated`);
				expect(nmActive()).toContain(`br0-port:${NM_NIC}:activated`);
				expect(nmValue("connection.autoconnect")).toBe("no");
				// The window was armed again at "br0 is up" and the apply phase's timer is gone.
				expect(timerLeft("neo-net-rollback.timer")).toBeGreaterThan(0);
				expect(timerLeft("neo-net-rollback.timer")).toBeLessThanOrEqual(61);
				expect(timerActive("neo-net-rollback-budget.timer")).toBe(false);
				expect(sh(`grep -l 'id=br0' ${NM_KEYFILES}/*.nmconnection`)).toContain(
					"br0",
				);
				const oldFile = sh(
					`grep -l '^uuid=${nmValue("connection.uuid")}$' ${NM_KEYFILES}/*.nmconnection`,
				).trim();
				expect(sh(`cat ${oldFile}`)).toContain("autoconnect=false");
				// What a power cycle does: NetworkManager and the transient timer are gone, the marker on disk stays.
				sh(
					"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer; systemctl stop NetworkManager.service; rm -rf /run/neo-net",
				);
				const boot = run([
					"systemctl",
					"start",
					"neo-net-boot-rollback.service",
				]);
				expect(boot.status, boot.err).toBe(0);
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				expect(sh(`ls ${NM_KEYFILES}`)).not.toContain("br0");
				expect(sh(`cat ${oldFile}`)).not.toContain("autoconnect=false");
				// A real boot has no bridge device yet; the test removes the one that is still there.
				run([
					"bash",
					"-c",
					"ip link set br0 down; ip link delete br0 type bridge",
				]);
				sh("systemctl start NetworkManager.service");
				await until(
					"NetworkManager",
					() => nmcli("general", "status").status === 0,
					60_000,
				);
				await waitForProfile();
				expect(nmActive()).toContain(`${NM_PROFILE}:${NM_NIC}:activated`);
				expect(
					nmcli("-t", "-f", "NAME", "connection", "show").out,
				).not.toContain("br0");
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				expect(r.err).toMatch(/rolled back/);
			} finally {
				await settle(job);
			}
		},
		60 * 60_000,
	);

	it(
		"NetworkManager stopped during the window: the timer's rollback restores through the files and starts NetworkManager again, so the host is back on its old configuration without a reboot",
		async () => {
			cleanState();
			const job = installNetBackground(
				"--nic",
				NM_NIC,
				"--confirm-seconds",
				"30",
			);
			try {
				await bridgeIsUp(job);
				expect(nmActive()).toContain("br0:br0:activated");
				// An upgrade or an admin: NetworkManager is away when the window ends.
				sh("systemctl stop NetworkManager.service");
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				// The rollback said it could not ask NetworkManager, did it through the files, started NetworkManager and said
				// rolled back.
				expect(r.err).toMatch(/rolled back/);
				const journal = sh("journalctl -u neo-net-rollback --no-pager");
				expect(journal).toContain("restoring through its files");
				expect(journal).toContain("starting it");
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				expect(sh(`ls ${NM_KEYFILES}`)).not.toContain("br0");
				expect(exists("/sys/class/net/br0")).toBe(false);
				// Nobody started NetworkManager but the rollback: the old profile autoconnects and holds the NIC and its address.
				expect(sh("systemctl is-active NetworkManager.service").trim()).toBe(
					"active",
				);
				await until(
					"NetworkManager",
					() => nmcli("general", "status").status === 0,
					60_000,
				);
				await waitForProfile();
				expect(nmActive()).toContain(`${NM_PROFILE}:${NM_NIC}:activated`);
				expect(nmValue("connection.autoconnect")).toBe("yes");
				expect(addrOf(NM_NIC)).toContain("192.0.2.50/24");
				expect(
					nmcli("-t", "-f", "NAME", "connection", "show").out,
				).not.toContain("br0");
				expect(exists("/sys/class/net/br0")).toBe(false);
			} finally {
				run(["systemctl", "start", "NetworkManager.service"]);
				await settle(job);
			}
		},
		60 * 60_000,
	);

	it(
		"NetworkManager that cannot be started (masked) when the window ends: the rollback fails and says so, the change stays pending, neo-net-confirm refuses it, and a later run finishes it",
		async () => {
			cleanState();
			const job = installNetBackground(
				"--nic",
				NM_NIC,
				"--confirm-seconds",
				"30",
			);
			try {
				await bridgeIsUp(job);
				sh("systemctl mask --now NetworkManager.service");
				const r = await job.done;
				expect(r.status, r.out + r.err).not.toBe(0);
				// No "has been rolled back": the files are back, the network is not.
				expect(r.err).not.toMatch(/has been rolled back/);
				expect(r.err).toContain("could not be restored yet");
				const journal = sh("journalctl -u neo-net-rollback --no-pager");
				expect(journal).toContain("could not be started");
				expect(journal).toContain("network is NOT up");
				expect(exists("/var/lib/neo-net/pending")).toBe(true);
				const backup = sh("ls -d /var/lib/neo-net/backup-*")
					.trim()
					.split("\n")
					.pop();
				expect(exists(`${backup}/rolled-back`)).toBe(false);
				expect(exists(`${backup}/rollback-failed`)).toBe(true);
				// The files are restored: the boot unit, and a start of NetworkManager, find the old configuration.
				expect(sh(`ls ${NM_KEYFILES}`)).not.toContain("br0");
				// The owner is told the state, and confirming does not remove `pending` (the boot-time restore).
				const confirm = run(["/usr/local/sbin/neo-net-confirm"]);
				expect(confirm.status).toBe(1);
				expect(confirm.out).not.toContain("confirmed");
				expect(confirm.err).toContain("half restored");
				expect(exists("/var/lib/neo-net/pending")).toBe(true);
				// NetworkManager can start again: the retry the message names finishes the rollback.
				sh("systemctl unmask NetworkManager.service");
				const retry = run(["/usr/local/lib/neo/net/rollback.sh", "--pending"]);
				expect(retry.status, retry.err).toBe(0);
				expect(exists("/var/lib/neo-net/pending")).toBe(false);
				expect(exists(`${backup}/rollback-failed`)).toBe(false);
				expect(exists(`${backup}/rolled-back`)).toBe(true);
				await until(
					"NetworkManager",
					() => nmcli("general", "status").status === 0,
					60_000,
				);
				await waitForProfile();
				expect(nmActive()).toContain(`${NM_PROFILE}:${NM_NIC}:activated`);
			} finally {
				run(["systemctl", "unmask", "NetworkManager.service"]);
				run(["systemctl", "start", "NetworkManager.service"]);
				await settle(job);
			}
		},
		60 * 60_000,
	);

	it(
		"a confirmed change keeps br0 with the NIC's address and MAC, and it survives a restart of NetworkManager",
		async () => {
			cleanState();
			const job = installNetBackground(
				"--nic",
				NM_NIC,
				"--confirm-seconds",
				"90",
			);
			try {
				await bridgeIsUp(job);
				const confirm = run(["/usr/local/sbin/neo-net-confirm"]);
				expect(confirm.status, confirm.err).toBe(0);
				const r = await job.done;
				expect(r.status, r.out + r.err).toBe(0);
				expect(r.out).toContain("br0 confirmed");
				expect(addrOf("br0")).toContain("192.0.2.50/24");
				expect(sh("cat /sys/class/net/br0/address").trim()).toBe(nicMac);
				expect(sh(`readlink /sys/class/net/${NM_NIC}/master`).trim()).toMatch(
					/br0$/,
				);
				// The old profile is off and stays off; the port is what holds the NIC.
				expect(nmValue("connection.autoconnect")).toBe("no");
				expect(nmActive()).not.toContain(`${NM_PROFILE}:${NM_NIC}`);
				expect(nmActive()).toContain(`br0-port:${NM_NIC}:activated`);
				expect(sh("grep '^NEO_BRIDGE=' /etc/neo/neo.env").trim()).toBe(
					"NEO_BRIDGE=br0",
				);
				// A restart of NetworkManager (the closest thing to a boot here) keeps the bridge and its port.
				sh("systemctl restart NetworkManager.service");
				await until(
					"br0 after the restart",
					() => {
						const active = nmActive();
						return (
							active.includes("br0:br0:activated") &&
							active.includes(`br0-port:${NM_NIC}:activated`) &&
							addrOf("br0").includes("192.0.2.50/24")
						);
					},
					90_000,
				);
				expect(nmActive()).not.toContain(`${NM_PROFILE}:${NM_NIC}`);
				expect(sh("cat /sys/class/net/br0/address").trim()).toBe(nicMac);
				// The container's own way out was never touched.
				expect(addrOf("eth0")).toContain("inet ");
			} finally {
				await settle(job);
			}
		},
		60 * 60_000,
	);
});
