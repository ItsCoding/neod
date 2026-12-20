import { describe, expect, test } from "vitest";
import { classifyUrl, frameCheck, type UrlContext } from "./desktop-url.js";

const ctx: UrlContext = {
	zone: "lab.example.test",
	panelOrigins: ["https://neo.lab.example.test", "https://neo.example.test"],
	routes: [
		{ routeId: "aaaaaaaaaaaa", label: "wiki" },
		{ routeId: "bbbbbbbbbbbb", label: "nas" },
	],
};
const noGateway: UrlContext = { zone: null, panelOrigins: [], routes: [] };

const kind = (input: string, c: UrlContext = ctx) => classifyUrl(input, c).kind;
const reason = (input: string, c: UrlContext = ctx) => {
	const result = classifyUrl(input, c);
	return result.kind === "refused" ? result.reason : result.kind;
};

describe("classifyUrl: neod addresses are the only frameable ones", () => {
	test("a route of the gateway is a service, with its path, query and fragment", () => {
		expect(classifyUrl("https://wiki.lab.example.test", ctx)).toEqual({
			kind: "service",
			routeId: "aaaaaaaaaaaa",
			label: "wiki",
			origin: "https://wiki.lab.example.test",
			path: "/",
		});
		expect(
			classifyUrl("https://wiki.lab.example.test/a/b?x=1#top", ctx),
		).toMatchObject({ kind: "service", path: "/a/b?x=1#top" });
		// no scheme: https is assumed; case and a default port do not matter
		expect(classifyUrl("Wiki.Lab.Example.Test", ctx)).toMatchObject({
			kind: "service",
			label: "wiki",
		});
		expect(
			classifyUrl("https://wiki.lab.example.test:443/", ctx),
		).toMatchObject({
			kind: "service",
			origin: "https://wiki.lab.example.test",
		});
		expect(
			classifyUrl("  https://nas.lab.example.test/x  ", ctx),
		).toMatchObject({ kind: "service", routeId: "bbbbbbbbbbbb", path: "/x" });
	});

	test("the panel, under any of its names, is never opened", () => {
		for (const input of [
			"https://neo.lab.example.test",
			"https://neo.lab.example.test/home",
			"neo.lab.example.test",
			"https://neo.example.test/",
			"https://NEO.lab.example.test:8444/",
		])
			expect(kind(input), input).toBe("panel");
		// the reserved label is the panel even when no panel origin is known
		expect(
			kind("https://neo.lab.example.test", { ...ctx, panelOrigins: [] }),
		).toBe("panel");
	});

	test("an address in the zone that is not a route of the gateway is refused", () => {
		expect(reason("https://ghost.lab.example.test")).toBe("unknown-app");
		expect(reason("https://lab.example.test")).toBe("not-an-app");
		expect(reason("https://a.wiki.lab.example.test")).toBe("not-an-app");
		expect(reason("https://wiki.lab.example.test.")).toBe("not-an-app");
		expect(reason("https://wiki.lab.example.test:8443/")).toBe("port");
		expect(reason("http://wiki.lab.example.test/")).toBe("http-in-zone");
		// a punycode (look-alike) label is not a gateway label
		expect(reason("https://wik\u0456.lab.example.test")).toBe("not-an-app");
	});

	test("a name that only ends like the zone is external", () => {
		for (const input of [
			"https://wiki.lab.example.test.evil.test/",
			"https://wiki-lab.example.test/",
			"https://wiki.xlab.example.test/",
			"https://wiki.lab.example.test.attacker.net",
			"https://lab.example.test.evil.test/",
		])
			expect(kind(input), input).toBe("external");
	});

	test("path tricks that would redirect the grant exchange are refused", () => {
		// "//evil.test" and "/\evil.test" are hosts to a browser; neither may reach `next`
		expect(reason("https://wiki.lab.example.test//evil.test")).toBe("path");
		expect(reason("https://wiki.lab.example.test/\\evil.test")).toBe(
			"characters",
		);
		expect(reason(`https://wiki.lab.example.test/${"a".repeat(2100)}`)).toBe(
			"too-long",
		);
	});

	test("without gateway names nothing is a neod address", () => {
		expect(kind("https://wiki.lab.example.test", noGateway)).toBe("external");
		expect(kind("https://example.com", noGateway)).toBe("external");
	});
});

describe("classifyUrl: hostile input", () => {
	test("script, data, file, blob and other schemes are refused however they are spelled", () => {
		for (const input of [
			"javascript:alert(1)",
			"JavaScript:alert(1)",
			"javascript://%0aalert(1)",
			"java\nscript:alert(1)",
			"java\tscript:alert(1)",
			" javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"data:text/html;base64,PHNjcmlwdD4=",
			"file:///etc/passwd",
			"file://localhost/etc/passwd",
			"blob:https://wiki.lab.example.test/3d5e7f",
			"about:blank",
			"vbscript:msgbox(1)",
			"mailto:a@b.test",
			"ftp://example.com/x",
			"ws://wiki.lab.example.test/",
			"wss://wiki.lab.example.test/",
			"chrome://settings",
			"view-source:https://example.com",
			"http:example.com",
			"https:/example.com",
			"a:b",
		])
			expect(reason(input), JSON.stringify(input)).toMatch(
				/^(scheme|characters)$/,
			);
	});

	test("credentials and the @ trick are refused, whichever host looks like the real one", () => {
		for (const input of [
			"https://wiki.lab.example.test@evil.test/",
			"https://wiki.lab.example.test:pw@evil.test/",
			"https://user:pw@wiki.lab.example.test/",
			"https://@wiki.lab.example.test/",
			"https://:@wiki.lab.example.test/",
			"https://wiki.lab.example.test%40evil.test@evil.test/",
			"user@example.com",
		])
			expect(reason(input), input).toBe("userinfo");
		// the real host of "https://evil.test\@wiki..." is evil.test: a backslash is refused outright
		expect(reason("https://evil.test\\@wiki.lab.example.test/")).toBe(
			"characters",
		);
	});

	test("whitespace, control, bidi and zero-width characters are refused", () => {
		for (const input of [
			"https://exa mple.com",
			"https://example.com/a b",
			"https://example.com/\r\nHost: evil.test",
			"https://example.com/\u0000",
			"https://example.com/\u0085",
			// built from code points: invisible characters do not belong in source
			...[0x200b, 0x202e, 0x2028, 0xfeff, 0xad, 0x2066].map(
				(c) => `https://exam${String.fromCodePoint(c)}ple.com/`,
			),
		])
			expect(reason(input), JSON.stringify(input)).toBe("characters");
	});

	test("scheme-relative, empty and over-long input are refused", () => {
		expect(reason("//example.com")).toBe("scheme-relative");
		expect(reason("")).toBe("empty");
		expect(reason("   ")).toBe("empty");
		expect(reason(`https://example.com/${"a".repeat(2100)}`)).toBe("too-long");
		expect(reason("https://")).toBe("invalid");
		expect(reason("http://:80")).toBe("invalid");
		expect(reason("https://ex ample")).toBe("characters");
	});

	test("loopback, link-local, metadata and other special addresses are refused, in every spelling", () => {
		for (const input of [
			"http://127.0.0.1",
			"http://127.0.0.1:8080/x",
			"http://127.1",
			"http://0x7f.0.0.1",
			"http://2130706433",
			"http://017700000001",
			"http://0.0.0.0",
			"http://0",
			"http://169.254.169.254/latest/meta-data",
			"http://169.254.170.2",
			"http://100.100.100.200",
			"http://168.63.129.16",
			"http://192.0.0.192",
			"http://100.64.0.1",
			"http://100.127.255.254",
			"http://198.18.0.1",
			"http://224.0.0.1",
			"http://255.255.255.255",
			"http://192.0.2.1",
			"http://localhost",
			"http://localhost:3000",
			"http://app.localhost",
			"http://LOCALHOST./",
		])
			expect(reason(input), input).toBe("special-address");
	});

	test("IPv6 literals are refused", () => {
		for (const input of [
			"http://[::1]/",
			"https://[::1]:8443",
			"http://[fe80::1]",
			"http://[::ffff:127.0.0.1]",
			"[::1]:80",
		])
			expect(reason(input), input).toBe("ipv6");
	});

	test("names that carry an IP address (DNS rebinding helpers) are refused", () => {
		for (const input of [
			"http://127.0.0.1.nip.io",
			"https://192-168-1-5.sslip.io",
			"https://10.0.0.1.xip.io",
			"https://anything.localtest.me",
			"https://localtest.me",
			"https://app.lvh.me",
			"https://169.254.169.254.example.com",
			"https://1.2.3.4.example.com",
			"https://foo-10-0-0-1.example.com",
			"https://foo.traefik.me",
		])
			expect(reason(input), input).toBe("rebind-name");
	});
});

describe("classifyUrl: LAN devices and the open internet", () => {
	test("a private IPv4 literal is a LAN device", () => {
		expect(classifyUrl("http://192.168.1.50:8123", ctx)).toEqual({
			kind: "lan",
			url: "http://192.168.1.50:8123/",
			host: "192.168.1.50",
			ip: "192.168.1.50",
			port: 8123,
			scheme: "http",
		});
		for (const input of [
			"https://10.0.0.7",
			"http://172.16.0.1/x",
			"http://172.31.255.254",
			"192.168.0.1:80",
		])
			expect(kind(input), input).toBe("lan");
	});

	test("just outside the private ranges is not a LAN device", () => {
		expect(kind("http://172.15.0.1")).toBe("external");
		expect(kind("http://172.32.0.1")).toBe("external");
		expect(kind("http://192.169.0.1")).toBe("external");
		expect(kind("http://11.0.0.1")).toBe("external");
		expect(kind("http://8.8.8.8")).toBe("external");
	});

	test("a name that reads like a home network device is a LAN candidate, the server decides", () => {
		for (const input of [
			"https://nas.home.arpa:5001",
			"http://printer.local",
			"http://router.lan/admin",
			"http://nas:5000",
			"nas:5000/x",
		])
			expect(kind(input), input).toBe("lan");
		expect(classifyUrl("https://nas.home.arpa:5001", ctx)).toMatchObject({
			ip: null,
			port: 5001,
			scheme: "https",
		});
	});

	test("any other http(s) address is external and normalized", () => {
		expect(classifyUrl("example.com", ctx)).toEqual({
			kind: "external",
			url: "https://example.com/",
		});
		expect(classifyUrl("http://Example.COM/a?b=1#c", ctx)).toEqual({
			kind: "external",
			url: "http://example.com/a?b=1#c",
		});
		// an IDN look-alike becomes punycode, so what opens is what is shown
		const idn = classifyUrl("https://ex\u0430mple.com/", ctx);
		expect(idn).toMatchObject({ kind: "external" });
		expect(idn.kind === "external" && idn.url).toContain("xn--");
	});
});

describe("frameCheck", () => {
	const panel = "https://neo.lab.example.test";

	test("a name under the panel's zone can be framed", () => {
		expect(frameCheck("https://wiki.lab.example.test", panel)).toEqual({
			ok: true,
		});
		// a panel published under a wider name frames the zone's apps (same site)
		expect(
			frameCheck("https://wiki.lab.example.test", "https://neo.example.test"),
		).toEqual({ ok: true });
	});

	test("the panel's own origin and host are never framed", () => {
		expect(frameCheck(panel, panel)).toEqual({
			ok: false,
			reason: "same-origin",
		});
		expect(frameCheck("https://neo.lab.example.test", panel)).toMatchObject({
			ok: false,
		});
	});

	test("another site, plain http, a port, a path, credentials and addresses are refused", () => {
		const cases: [string, string, string][] = [
			["https://wiki.other.test", panel, "cross-site"],
			["https://wiki.lab.example.test.evil.test", panel, "cross-site"],
			["http://wiki.lab.example.test", panel, "not-https"],
			["https://wiki.lab.example.test:8443", panel, "shape"],
			["https://wiki.lab.example.test/x", panel, "shape"],
			["https://u:p@wiki.lab.example.test", panel, "shape"],
			["javascript:alert(1)", panel, "shape"],
			["not a url", panel, "shape"],
			["https://wiki.lab.example.test", "http://127.0.0.1:8080", "cross-site"],
			["https://wiki.lab.example.test", "http://localhost:8080", "cross-site"],
			["https://wiki.com", "https://neo.com", "cross-site"],
			["https://xn--wik-9qa.lab.example.test", panel, "shape"],
		];
		for (const [service, from, expected] of cases)
			expect(frameCheck(service, from), service).toEqual({
				ok: false,
				reason: expected,
			});
	});
});
