import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	C2,
	CF_PORT,
	CF_TOKEN,
	c1Address,
	c2Address,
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
	ZONE,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { waitFor } from "./vm-api.js";

// Card 2b.4 on a real host: the LAN-mode DNS instance (dnsmasq as neo-dns, bound to c1's address on the Docker bridge,
// which stands for the NUC's LAN address). c2 is the LAN client, and also the router / upstream resolver: a small DNS
// server (tests/fakes/fake-router-dns.ts) that forwards, drops private answers or knows nothing of the zone.
// Not verified here: a real router (conditional forwarding, rebind protection, UniFi), Android Private DNS, browser
// DNS-over-HTTPS, and a real Cloudflare zone for the public wildcard (the fake API stands in).
const remote = `/var/tmp/neo-dns-lan-test-${process.pid}`;
const UNIT = "neo-dns-lan.service";
const CONF = "/var/lib/neo-gateway/dns/lan.conf";
const REBIND_NAME = "rebind.example.net";

interface Answer {
	rcode: string;
	addresses: string[];
}

interface Check {
	id: string;
	state: string;
	detail: string;
	fix: string | null;
}

describe.skipIf(skipRealHost)("LAN-mode DNS on a real host", () => {
	let host: GatewayHost;
	let c1Ip = "";
	let c2Ip = "";
	let defaultRoute = "";

	const ask = (
		name: string,
		type: "A" | "AAAA" = "A",
		server = c1Ip,
	): Answer => {
		const r = runC2([
			"/usr/local/bin/node",
			`${FAKES}/dns-query.mjs`,
			server,
			name,
			type,
		]);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as Answer;
	};
	const active = () => run(["systemctl", "is-active", UNIT]).out.trim();

	/** (Re)starts the router stand-in in c2 with a behaviour; it is also the instance's upstream. */
	const startRouter = (behavior: string) => {
		runC2(["systemctl", "stop", "ct-router.service"]);
		runC2(["systemctl", "reset-failed", "ct-router.service"]);
		const r = runC2([
			"systemd-run",
			"--quiet",
			"--collect",
			"--unit=ct-router",
			"/usr/local/bin/node",
			`${FAKES}/fake-router-dns.ts`,
			"--port",
			"53",
			"--host",
			c2Ip,
			"--behavior",
			behavior,
			"--zone",
			ZONE,
			"--lan-ip",
			c1Ip,
			"--answer",
			"example.com=93.184.216.34",
			"--answer",
			`${REBIND_NAME}=10.9.8.7`,
		]);
		expect(r.status, r.err).toBe(0);
		// UDP: wait until it answers
		const deadline = Date.now() + 15_000;
		for (;;) {
			const a = JSON.parse(
				runC2([
					"/usr/local/bin/node",
					`${FAKES}/dns-query.mjs`,
					c2Ip,
					"example.com",
				])
					.out.trim()
					.split("\n")
					.at(-1) ?? "{}",
			) as Answer;
			if (a.rcode === "NOERROR") return;
			if (Date.now() > deadline)
				throw new Error("the router stand-in is silent");
		}
	};

	const verify = () => {
		const result = host.api.do<{ checks: Check[] }>("network.dns.verify", {
			mode: "lan",
		});
		return Object.fromEntries(result.checks.map((c) => [c.id, c]));
	};

	beforeAll(async () => {
		startC2();
		host = await installGatewayHost(remote, [
			"home",
			"settings.network",
			"gateway.lan-dns",
		]);
		const query = `${root}/tests/integration-real/dns-query.mjs`;
		copyInto(container, query, `${FAKES}/`);
		run(["chmod", "-R", "a+rX", FAKES]);
		c1Ip = c1Address();
		c2Ip = c2Address();
		prepareC2();
		copyInto(C2, query, `${FAKES}/`);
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
		startRouter("forward");
		host.api.do("network.dns.lan.update", { upstreams: [c2Ip] });
		const status = host.api.do<{ lan: { enabled: boolean; active: boolean } }>(
			"network.dns.setEnabled",
			{ mode: "lan", enabled: true },
		);
		expect(status.lan).toMatchObject({ enabled: true, active: true });
		defaultRoute = sh("ip -4 route show default | head -1").trim();
	}, 40 * 60_000);

	afterAll(() => {
		if (process.env.NEO_TEST_KEEP === "1") return;
		if (defaultRoute) run(["bash", "-c", `ip route replace ${defaultRoute}`]);
		removeGatewayHost(host);
		sh(
			"systemctl stop neo-dns-ts.service neo-dns-lan.service 2>/dev/null; true",
		);
		stopC2();
	}, 300_000);

	it("the instance listens on c1's LAN address only, as dnsmasq of the neo-dns user", () => {
		const lines = sh("ss -H -lunp")
			.split("\n")
			.filter((l) => /:53\s/.test(l));
		const mine = lines.filter((l) => l.includes(`${c1Ip}:53`));
		expect(mine, lines.join("\n")).toHaveLength(1);
		expect(mine[0]).toContain("dnsmasq");
		for (const bad of ["0.0.0.0:53", "*:53", "[::]:53", "127.0.0.1:53"])
			expect(
				lines.some((l) => l.trim().split(/\s+/)[3] === bad),
				`${bad} in\n${lines.join("\n")}`,
			).toBe(false);
		expect(sh("ps -o user= -C dnsmasq")).toContain("neo-dns");
		expect(sh(`stat -c '%a %U:%G' ${CONF}`).trim()).toBe("640 neo:neo-dns");
		const conf = sh(`cat ${CONF}`);
		expect(conf).toContain(`server=${c2Ip}\n`);
		expect(conf).toContain("stop-dns-rebind\n");
		expect(conf).toContain(`rebind-domain-ok=/${ZONE}/\n`);
		expect(conf).not.toContain(`server=${c1Ip}`);
	});

	it("answers the zone and forwards example.com through the upstream", () => {
		expect(ask(PANEL_HOST)).toEqual({ rcode: "NOERROR", addresses: [c1Ip] });
		expect(ask(`verify-ab12cd.${ZONE}`)).toEqual({
			rcode: "NOERROR",
			addresses: [c1Ip],
		});
		expect(ask("example.com")).toEqual({
			rcode: "NOERROR",
			addresses: ["93.184.216.34"],
		});
		// the upstream was asked about example.com, but never about the zone (the instance answers the zone itself)
		expect(ask("lab.example.test.evil.example").addresses).toEqual([]);
	});

	it("a rebinding answer from the upstream (a public name resolving to 10.x) is dropped", () => {
		const a = ask(REBIND_NAME);
		console.log(`rebinding answer: ${JSON.stringify(a)}`);
		expect(a.addresses).toEqual([]);
		expect(a.rcode).not.toBe("NOERROR");
	});

	it("the zone's private answer is allowed (rebind-domain-ok)", () => {
		// An answer with a private address for a name of the zone is exactly what stop-dns-rebind would drop elsewhere.
		expect(ask(PANEL_HOST)).toEqual({ rcode: "NOERROR", addresses: [c1Ip] });
	});

	it("c2 with c1 as its resolver opens https://neo.lab.example.test (internal CA)", () => {
		const backup = runC2(["cat", "/etc/resolv.conf"]).out;
		try {
			const w = runC2([
				"bash",
				"-c",
				`printf 'nameserver ${c1Ip}\\n' > /etc/resolv.conf`,
			]);
			expect(w.status, w.err).toBe(0);
			const r = runC2([
				"curl",
				"-sS",
				"--max-time",
				"20",
				"--cacert",
				"/var/tmp/neo-root.crt",
				"-w",
				"\n%{http_code}",
				`https://${PANEL_HOST}/healthz`,
			]);
			expect(r.err).toBe("");
			expect(r.out.trim().split("\n").at(-1)).toBe("200");
		} finally {
			runC2(["bash", "-c", `cat > /etc/resolv.conf <<'EOF'\n${backup}EOF`]);
		}
	});

	it("Verify (LAN): the instance checks pass; the router path follows what the router does", async () => {
		// c1's default route goes through c2, so c2 is "the router" the host asks.
		const original = defaultRoute;
		try {
			const swap = run([
				"bash",
				"-c",
				`ip route replace default via ${c2Ip} dev eth0`,
			]);
			expect(swap.status, swap.err).toBe(0);

			startRouter("forward");
			let by = verify();
			for (const id of [
				"unit",
				"panel-name",
				"wildcard",
				"forwarding",
				"certificate",
				"router-path",
				"no-loop",
			])
				expect(by[id]?.state, `${id}: ${by[id]?.detail}`).toBe("pass");
			expect(by["client-notes"]?.detail).toContain("DNS-over-HTTPS");

			startRouter("nxdomain");
			by = verify();
			expect(by["router-path"]?.state).toBe("fail");
			expect(by["router-path"]?.detail).toBe(
				`The router does not forward ${ZONE} to ${c1Ip}.`,
			);

			startRouter("rebind-drops");
			by = verify();
			expect(by["router-path"]?.state).toBe("fail");
			expect(by["router-path"]?.detail).toContain("drops private answers");
			expect(by["router-path"]?.detail).toContain(ZONE);

			startRouter("forward");
		} finally {
			run(["bash", "-c", `ip route replace ${original}`]);
		}
	}, 180_000);

	it("upstream lists with this host, loopback or injection are refused and the config is unchanged", () => {
		const before = sh(`cat ${CONF}`);
		for (const upstreams of [
			[c1Ip],
			["127.0.0.1"],
			["1.1.1.1\nport=1"],
			["fe80::1"],
		]) {
			const a = host.api.mutate("network.dns.lan.update", { upstreams });
			expect(a.error, JSON.stringify(upstreams)).toBeDefined();
		}
		expect(sh(`cat ${CONF}`)).toBe(before);
	});

	it("the unit scores below 4.0", () => {
		const score = run(["systemd-analyze", "security", UNIT]);
		const match =
			/Overall exposure level for neo-dns-lan\.service: ([\d.]+)/.exec(
				score.out,
			);
		expect(match, score.out).not.toBeNull();
		console.log(`systemd-analyze security ${UNIT}: ${match?.[1]}`);
		expect(Number(match?.[1])).toBeLessThan(4.0);
	});

	it("public wildcard: one non-proxied A record for the LAN address, the LAN unit goes off; off deletes it and brings the unit back", async () => {
		const records = () =>
			JSON.parse(
				sh(
					`curl -sS -H 'authorization: Bearer ${CF_TOKEN}' 'http://127.0.0.1:${CF_PORT}/client/v4/zones' | head -c 2000`,
				),
			) as { result: Array<{ id: string; name: string }> };
		const zoneId =
			records().result.find((z) => z.name === NAMES.base)?.id ?? "";
		const wildcardRecords = () =>
			(
				JSON.parse(
					sh(
						`curl -sS -H 'authorization: Bearer ${CF_TOKEN}' 'http://127.0.0.1:${CF_PORT}/client/v4/zones/${zoneId}/dns_records?type=A'`,
					),
				) as {
					result: Array<{ name: string; content: string; proxied?: boolean }>;
				}
			).result.filter((r) => r.name === `*.${ZONE}`);

		const on = host.api.do<{
			lan: { enabled: boolean; active: boolean };
			lanSettings: { publicWildcard: boolean };
		}>("network.dns.publicWildcard.set", { enabled: true });
		expect(on.lanSettings.publicWildcard).toBe(true);
		expect(on.lan).toMatchObject({ enabled: false, active: false });
		expect(active()).not.toBe("active");
		expect(run(["test", "-e", CONF]).status).not.toBe(0);
		expect(wildcardRecords()).toMatchObject([
			{ name: `*.${ZONE}`, content: c1Ip, proxied: false },
		]);

		// the names are pinned while the record exists
		const rename = host.api.mutate("network.gateway.configure", {
			names: { base: NAMES.base, sub: "home" },
		});
		expect(rename.error?.data?.code).toBe("CONFLICT");

		const off = host.api.do<{
			lan: { enabled: boolean; active: boolean };
			lanSettings: { publicWildcard: boolean };
		}>("network.dns.publicWildcard.set", { enabled: false });
		expect(off.lanSettings.publicWildcard).toBe(false);
		expect(off.lan).toMatchObject({ enabled: true, active: true });
		expect(wildcardRecords()).toEqual([]);
		expect(active()).toBe("active");
		expect(ask(PANEL_HOST).addresses).toEqual([c1Ip]);
	}, 120_000);

	it("a stopped LAN unit is started again by neo, and disable frees the port", async () => {
		sh(`systemctl stop ${UNIT}`);
		await waitFor(
			"neo to start the LAN DNS unit again",
			() => active() === "active",
			90_000,
			2000,
		);
		host.api.do("network.dns.setEnabled", { mode: "lan", enabled: false });
		expect(active()).not.toBe("active");
		expect(run(["test", "-e", CONF]).status).not.toBe(0);
		expect(sh("ss -H -lun")).not.toContain(`${c1Ip}:53`);
	}, 150_000);
});
