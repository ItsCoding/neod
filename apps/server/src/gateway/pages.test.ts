import { describe, expect, test } from "vitest";
import {
	AUTH_DOWN,
	authDownExpression,
	desktopRefusal,
	escapeHtml,
	HOST_PLACEHOLDER,
	NOT_FOUND,
	pageHtml,
	pagePlaceholders,
	pageRoutes,
	refusal,
	UPSTREAM_DOWN,
} from "./pages.js";

describe("escapeHtml", () => {
	test("escapes the five characters that matter in text and in an attribute", () => {
		expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe(
			"&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;",
		);
	});
});

describe("pageHtml", () => {
	const def = refusal("lan.lab.example.net", "tailnet");

	test("is one self-contained document: inline styles only, no script, no external asset, no braces", () => {
		const html = pageHtml(def);
		expect(html.startsWith("<!doctype html>")).toBe(true);
		expect(html).not.toMatch(/[{}]/);
		expect(html).not.toContain("<script");
		expect(html).not.toContain("<style");
		expect(html).not.toMatch(/(src|href)=|https?:\/\/|@import|url\(/i);
		expect(html.length).toBeLessThan(4500);
	});

	test("shows the host, a short title, the sentence and the next step", () => {
		const html = pageHtml(def);
		expect(html).toContain("lan.lab.example.net");
		expect(html).toContain("<title>Not reachable from this network</title>");
		expect(html).toContain("only open to certain networks");
		expect(html).toContain("Change this name&#39;s access in neod.");
		expect(html).toContain("Next</strong>");
	});

	test("light and dark by the browser's preference, dark first so an older browser keeps it", () => {
		const html = pageHtml(def);
		expect(html).toContain("color-scheme:dark;color-scheme:light dark");
		expect(html).toContain(
			"background:#000;background:light-dark(#fafafa,#000)",
		);
		// the one accent: neo's blue
		expect(html).toContain("color:#4f95ff;color:light-dark(#0b63e5,#4f95ff)");
	});

	test("escapes a hostile host, but passes Caddy's placeholders through", () => {
		const hostile = pageHtml({
			...def,
			host: `<img src=x onerror="alert(1)">`,
		});
		expect(hostile).not.toContain("<img");
		expect(hostile).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
		const placeholder = pageHtml(NOT_FOUND);
		expect(placeholder).toContain(HOST_PLACEHOLDER);
		expect(pageHtml(UPSTREAM_DOWN)).toContain("{http.error.status_code}");
	});

	test("an empty host leaves the chip out, and a script is added only when given", () => {
		const bare = pageHtml({ ...def, host: "" });
		expect(bare).not.toContain("word-break");
		expect(bare).not.toContain("<script");
		expect(pageHtml(def, "go()")).toContain("<script>go()</script>");
	});
});

describe("the wording of a refusal", () => {
	test("says only that the name exists and is limited, which kind of network the request came from, and what to do", () => {
		const via = {
			tailnet: "over Tailscale",
			lan: "from the LAN",
			private: "from another private network",
			other: "from another network",
		} as const;
		for (const [client, text] of Object.entries(via)) {
			const page = refusal("a.lab.example.net", client as keyof typeof via);
			expect(page.status).toBe(403);
			expect(page.line).toBe(
				`This name exists, but it is only open to certain networks. This request came ${text}.`,
			);
			expect(page.plain).toContain("a.lab.example.net");
			expect(page.plain).toContain(`came ${text}`);
		}
	});

	test("leads with changing the name's access in neod, whatever the owner or access kind; connecting from a network the name allows is the later option", () => {
		const { next } = refusal("a.lab.example.net", "other");
		expect(next.startsWith("Change this name's access in neod.")).toBe(true);
		expect(next).toContain("Or connect from a network the name allows.");
		// generic: no tab, no "Any", no named network kind (the name may be a cidrs, a desktop app, a machine or a stack)
		expect(next).not.toMatch(/tab|"Any"|the LAN or Tailscale/i);
		expect(next.indexOf("Change")).toBeLessThan(next.indexOf("connect"));
	});

	test("a Tailscale client is told that its DNS may point at the NUC's Tailscale address; no other client is", () => {
		expect(refusal("a.lab.example.net", "tailnet").next).toContain(
			"If this device is on the LAN but the request arrives over Tailscale, the name's DNS points at the NUC's Tailscale address.",
		);
		for (const client of ["lan", "private", "other"] as const)
			expect(refusal("a.lab.example.net", client).next).not.toContain("DNS");
	});

	test("never says who may open the name or what is behind it", () => {
		for (const client of ["tailnet", "lan", "private", "other"] as const) {
			const page = refusal("a.lab.example.net", client);
			const all = `${page.line} ${page.next} ${page.plain} ${pageHtml(page)}`;
			expect(all).not.toMatch(/LAN devices|devices on Tailscale|allowed/i);
			expect(all).not.toMatch(/stack|machine|VM|container/i);
		}
	});
});

describe("pageRoutes", () => {
	test("is a page for a browser, then the plain text; both terminal, the text one matching what is left", () => {
		const [html, text] = pageRoutes(refusal("a.lab.example.net", "other"), [
			"https://neo.example.test",
		]);
		// any case of text/html: Caddy's plain header matcher is case-sensitive, so a regular expression
		expect(html?.match).toEqual([
			{ header_regexp: { Accept: { pattern: "(?i)text/html" } } },
		]);
		expect(text?.match).toBeUndefined();
		expect(html?.terminal).toBe(true);
		expect(text?.terminal).toBe(true);
	});

	test("the headers: no store, no sniffing, the page's own policy, Vary: Accept", () => {
		const [html, text] = pageRoutes(NOT_FOUND, null) as Array<
			Record<string, any>
		>;
		const h = html?.handle[0].headers;
		expect(h["Cache-Control"]).toEqual(["no-store"]);
		expect(h["X-Content-Type-Options"]).toEqual(["nosniff"]);
		expect(h.Vary).toEqual(["Accept"]);
		expect(h["Content-Security-Policy"]).toEqual([
			"default-src 'none'; style-src-attr 'unsafe-inline'; frame-ancestors 'none'",
		]);
		expect(text?.handle[0].headers["Content-Security-Policy"]).toBeUndefined();
	});

	test("a page that shows the request's host is HTML only for a plain host name", () => {
		const [shown] = pageRoutes(NOT_FOUND, null) as Array<Record<string, any>>;
		expect(shown?.match[0].expression).toContain("matches('^[a-z0-9.-]+$')");
		const [literal] = pageRoutes(
			refusal("a.lab.example.net", "other"),
			null,
		) as Array<Record<string, any>>;
		expect(literal?.match[0].expression).toBeUndefined();
	});
});

describe("neod's sign-in being unavailable", () => {
	test("is its own page: it says so, and that the app was not asked, and does not blame the app", () => {
		expect(AUTH_DOWN.title).toBe("neod's sign-in is unavailable");
		expect(AUTH_DOWN.line).toContain("The app itself was not asked");
		expect(AUTH_DOWN.plain).toBe("neod's sign-in is unavailable");
		expect(pageHtml(AUTH_DOWN)).not.toContain("not answering");
	});

	test("is matched by the listener socket that failed", () => {
		expect(authDownExpression("/run/neo/svc-auth.sock")).toBe(
			"{http.error.status_code} in [502, 503, 504] && {http.reverse_proxy.upstream.hostport} == '/run/neo/svc-auth.sock'",
		);
	});
});

describe("the allowlist of the guard", () => {
	test("every page that carries a placeholder is listed by body, and nothing else is", () => {
		const entries = pagePlaceholders("/run/neo/svc-auth.sock");
		const bodies = entries.filter((e) => e.path.endsWith(".body"));
		expect(bodies.length).toBeGreaterThanOrEqual(8);
		for (const e of bodies)
			expect(e.value).toMatch(/\{http\.[a-z_.]+\}|^No app|^The app|^neod's/);
		for (const e of entries)
			expect(e.path.startsWith("apps.http.servers.*.")).toBe(true);
	});

	test("the expressions follow the socket the gateway was given", () => {
		const values = (socket: string) =>
			pagePlaceholders(socket)
				.filter((e) => e.path.endsWith("expression"))
				.map((e) => e.value);
		expect(values("/run/other/auth.sock")).toContain(
			authDownExpression("/run/other/auth.sock"),
		);
		expect(values("/run/other/auth.sock")).not.toContain(
			authDownExpression("/run/neo/svc-auth.sock"),
		);
	});
});

describe("the refusals of neod's service-auth listener", () => {
	test("401, 403 and 404 each have a title, a sentence, a next step and a plain text", () => {
		expect(desktopRefusal(401, "x.lab.example.net").plain).toBe(
			"Open this app from the neod desktop.",
		);
		expect(desktopRefusal(403, "").plain).toBe("Refused by neod");
		expect(desktopRefusal(404, "").plain).toBe("Not found");
		for (const status of [401, 403, 404] as const) {
			const page = desktopRefusal(status, "x.lab.example.net");
			expect(page.status).toBe(status);
			expect(pageHtml(page)).toContain(page.title);
			expect(page.next).toMatch(/desktop/);
		}
	});
});
