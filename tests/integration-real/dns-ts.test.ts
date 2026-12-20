import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	C2,
	CF_TOKEN,
	c1Address,
	copyInto,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	PANEL_HOST,
	prepareC2,
	removeGatewayHost,
	runC2,
	shareRootWithC2,
	startC2,
	stopC2,
	TS_IP,
	viaGateway,
	ZONE,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { setEnv, waitFor } from "./vm-api.js";

// Card 1b.3a on a real host: the Tailscale-mode DNS instance (dnsmasq as neo-dns, bound to the Tailscale address only,
// which is the dummy interface ts0 = 100.64.0.7 here). c2 is a second host on the Docker network that asks it.
// Not verified here: a real tailnet (split DNS in the admin console, MagicDNS at 100.100.100.100) and a real Tailscale
// address that appears after the unit started (ts0 is there from the start).
const remote = `/var/tmp/neo-dns-ts-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const UNIT = "neo-dns-ts.service";
const CONF = "/var/lib/neo-gateway/dns/ts.conf";

interface Answer {
	rcode: string;
	addresses: string[];
}

describe.skipIf(skipRealHost)("Tailscale-mode DNS on a real host", () => {
	let host: GatewayHost;
	let c1Ip = "";

	/** One query, from c1 or from c2 (which reaches ts0 through a host route via c1). */
	const ask = (
		from: "c1" | "c2",
		name: string,
		type: "A" | "AAAA" = "A",
		server = TS_IP,
	): Answer => {
		const args = [
			from === "c1" ? NODE : "/usr/local/bin/node",
			`${FAKES}/dns-query.mjs`,
			server,
			name,
			type,
		];
		const r = from === "c1" ? run(args) : runC2(args);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as Answer;
	};
	const active = () => run(["systemctl", "is-active", UNIT]).out.trim();

	beforeAll(async () => {
		startC2();
		host = await installGatewayHost(remote, ["home", "settings.network"]);
		const script = `${root}/tests/integration-real/dns-query.mjs`;
		copyInto(container, script, `${FAKES}/`);
		run(["chmod", "-R", "a+rX", FAKES]);
		c1Ip = c1Address();
		prepareC2();
		copyInto(C2, script, `${FAKES}/`);
		const route = runC2(["ip", "route", "replace", `${TS_IP}/32`, "via", c1Ip]);
		expect(route.status, route.err).toBe(0);
		host.api.do("network.gateway.configure", { names: NAMES, token: CF_TOKEN });
		await waitFor(
			"the wildcard certificate",
			() =>
				host.api.query<{ certificate: { state: string } }>(
					"network.gateway.status",
				).certificate.state === "valid",
			120_000,
			1000,
		);
		shareRootWithC2();
		const status = host.api.do<{
			tailscale: { enabled: boolean; active: boolean };
		}>("network.dns.setEnabled", { mode: "tailscale", enabled: true });
		expect(status.tailscale).toMatchObject({ enabled: true, active: true });
	}, 40 * 60_000);

	afterAll(() => {
		// NEO_TEST_KEEP=1 leaves the hosts as they are, to look at them after a failure.
		if (process.env.NEO_TEST_KEEP === "1") return;
		removeGatewayHost(host);
		sh(
			"systemctl stop neo-dns-ts.service neo-dns-lan.service 2>/dev/null; true",
		);
		stopC2();
	}, 300_000);

	it("the instance listens on the Tailscale address only, as dnsmasq", () => {
		const lines = sh("ss -H -lunp")
			.split("\n")
			.filter((l) => /:53\s/.test(l));
		const mine = lines.filter((l) => l.includes(`${TS_IP}:53`));
		expect(mine, lines.join("\n")).toHaveLength(1);
		expect(mine[0]).toContain("dnsmasq");
		for (const bad of [
			"0.0.0.0:53",
			"*:53",
			"[::]:53",
			"127.0.0.1:53",
			`${c1Ip}:53`,
		])
			expect(
				lines.some((l) => l.trim().split(/\s+/)[3] === bad),
				`${bad} in\n${lines.join("\n")}`,
			).toBe(false);
		expect(sh("ss -H -ltn")).toContain(`${TS_IP}:53`);
		expect(sh("ps -o user= -C dnsmasq")).toContain("neo-dns");
	});

	it("the panel name and a random name answer the Tailscale address, from c1 and from a host on the network", () => {
		for (const from of ["c1", "c2"] as const) {
			expect(ask(from, PANEL_HOST), from).toEqual({
				rcode: "NOERROR",
				addresses: [TS_IP],
			});
			expect(ask(from, `verify-ab12cd.${ZONE}`), from).toEqual({
				rcode: "NOERROR",
				addresses: [TS_IP],
			});
		}
	});

	it("another domain is REFUSED, and so is a lookalike of the zone", () => {
		for (const from of ["c1", "c2"] as const)
			expect(ask(from, "example.com"), from).toEqual({
				rcode: "REFUSED",
				addresses: [],
			});
		expect(ask("c1", "lab.example.test.evil.example")).toEqual({
			rcode: "REFUSED",
			addresses: [],
		});
		expect(ask("c1", "example.test")).toEqual({
			rcode: "REFUSED",
			addresses: [],
		});
	});

	it("AAAA of the zone is NODATA", () => {
		expect(ask("c1", PANEL_HOST, "AAAA").rcode).toBe("NODATA");
	});

	it("the dns user cannot read neo's state, the config is neo-written 0640 and the unit scores well", () => {
		expect(
			run(["runuser", "-u", "neo-dns", "--", "cat", "/var/lib/neo/neo.db"])
				.status,
		).not.toBe(0);
		expect(sh(`stat -c '%a %U:%G' ${CONF}`).trim()).toBe("640 neo:neo-dns");
		const score = run(["systemd-analyze", "security", UNIT]);
		const match =
			/Overall exposure level for neo-dns-ts\.service: ([\d.]+)/.exec(
				score.out,
			);
		expect(match, score.out).not.toBeNull();
		console.log(`systemd-analyze security ${UNIT}: ${match?.[1]}`);
		expect(Number(match?.[1])).toBeLessThan(4.0);
	});

	it("https to the panel through the name dnsmasq answers reaches the panel (the M2 gate)", () => {
		const ip = ask("c1", PANEL_HOST).addresses[0] ?? "";
		expect(ip).toBe(TS_IP);
		const r = viaGateway({ host: PANEL_HOST, path: "/healthz", ip });
		expect(r.code, r.err + r.body).toBe(200);
		const fromC2 = viaGateway({
			host: PANEL_HOST,
			path: "/healthz",
			ip: c1Ip,
			from: "c2",
		});
		expect(fromC2.code, fromC2.err).toBe(200);
	});

	it("Verify: the instance checks pass, split DNS fails with the exact steps (the fake tailnet has none)", () => {
		const result = host.api.do<{
			mode: string;
			checks: Array<{
				id: string;
				state: string;
				fix: string | null;
				detail: string;
			}>;
		}>("network.dns.verify", { mode: "tailscale" });
		const by = Object.fromEntries(result.checks.map((c) => [c.id, c]));
		for (const id of [
			"unit",
			"panel-name",
			"wildcard",
			"refuses-others",
			"certificate",
		])
			expect(by[id]?.state, `${id}: ${by[id]?.detail}`).toBe("pass");
		// Public DNS: .test is never delegated, so NXDOMAIN (pass) - or, without internet in the container, skipped.
		expect(["pass", "skipped"]).toContain(by["public-dns"]?.state);
		expect(by["split-dns"]?.state).toBe("fail");
		expect(by["split-dns"]?.fix).toBe(
			`Tailscale admin console > DNS > Add nameserver > Custom: ${TS_IP}, Restrict to domain: ${ZONE}`,
		);
	}, 60_000);

	it("a unit that was stopped is started again by neo", async () => {
		sh(`systemctl stop ${UNIT}`);
		expect(active()).not.toBe("active");
		// neo reconciles every 30 s and on every change of the gateway
		await waitFor(
			"neo to start the DNS unit again",
			() => active() === "active",
			90_000,
			2000,
		);
		expect(ask("c1", PANEL_HOST).addresses).toEqual([TS_IP]);
	}, 120_000);

	it("the instance is on after a restart of neo and of the unit (the file is there)", async () => {
		sh("systemctl restart neo.service");
		await host.api.waitHealthy();
		sh(`systemctl restart ${UNIT}`);
		expect(active()).toBe("active");
		expect(ask("c1", PANEL_HOST).addresses).toEqual([TS_IP]);
	}, 120_000);

	it("disable stops the unit, removes the file and frees the port; the unit does not start without a file", () => {
		host.api.do("network.dns.setEnabled", {
			mode: "tailscale",
			enabled: false,
		});
		expect(active()).not.toBe("active");
		expect(run(["test", "-e", CONF]).status).not.toBe(0);
		expect(sh("ss -H -lun")).not.toContain(`${TS_IP}:53`);
		sh(`systemctl start ${UNIT}; true`);
		expect(active()).not.toBe("active");
	});

	it("enabling without a Tailscale address is refused and nothing is written", async () => {
		// the fake CLI reports a stopped daemon: no address
		setEnv("FAKE_TAILSCALE_STATE", "stopped");
		sh("systemctl restart neo.service");
		await host.api.waitHealthy();
		const answer = host.api.mutate("network.dns.setEnabled", {
			mode: "tailscale",
			enabled: true,
		});
		expect(answer.error?.data?.code).toBe("CONFLICT");
		expect(answer.error?.message).toContain("Tailscale");
		expect(run(["test", "-e", CONF]).status).not.toBe(0);
	}, 120_000);
});
