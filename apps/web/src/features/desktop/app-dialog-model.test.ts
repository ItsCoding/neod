import { classifyUrl, type UrlContext } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	describeCheck,
	describeUrl,
	labelProblem,
	slugLabel,
} from "./app-dialog-model";

const ctx: UrlContext = {
	zone: "lab.example.test",
	panelOrigins: ["https://neo.lab.example.test"],
	routes: [{ routeId: "aaaaaaaaaaaa", label: "wiki" }],
};
const note = (input: string) => describeUrl(classifyUrl(input, ctx));

describe("describeUrl: what the address will do, in words", () => {
	it("nothing typed says nothing", () => {
		expect(describeUrl(null)).toBeNull();
	});

	it("an address of neod is a shortcut that opens in a window", () => {
		expect(note("https://wiki.lab.example.test/")).toMatchObject({
			tone: "ok",
			routable: false,
		});
		expect(note("https://wiki.lab.example.test/")?.text).toMatch(
			/shortcut to wiki.*window/,
		);
		expect(
			describeUrl(
				classifyUrl("https://wiki.lab.example.test/", ctx),
				() => "Team wiki",
			)?.text,
		).toMatch(/shortcut to Team wiki/);
	});

	it("an external address opens in a new browser tab and cannot be routed", () => {
		expect(note("https://example.org/")).toMatchObject({
			tone: "info",
			routable: false,
		});
		expect(note("https://example.org/")?.text).toMatch(/new browser tab/);
	});

	it("a device on the home network can be routed", () => {
		for (const input of [
			"http://192.168.1.50:8123",
			"http://10.0.0.5/",
			"http://172.16.4.2:5000",
			"http://nas.local/",
		])
			expect(note(input), input).toMatchObject({
				tone: "info",
				routable: true,
			});
	});

	it("neod itself is refused", () => {
		expect(note("https://neo.lab.example.test/")).toMatchObject({
			tone: "bad",
			text: "That is neod itself.",
			routable: false,
		});
	});

	it.each([
		"javascript:alert(1)",
		"data:text/html,x",
		"file:///etc/passwd",
		"//evil.test",
		"https://user@example.org/",
		"http://127.0.0.1/",
		"http://169.254.169.254/",
		"http://[::1]/",
		"http://127.0.0.1.nip.io/",
	])("%s is refused, never routable, and says why", (input) => {
		const result = note(input);
		expect(result?.tone).toBe("bad");
		expect(result?.routable).toBe(false);
		expect(result?.text.length).toBeGreaterThan(5);
	});
});

describe("slugLabel and labelProblem", () => {
	it("turns an app name into a valid label", () => {
		expect(slugLabel("Home Assistant")).toBe("home-assistant");
		expect(slugLabel("  Plex!!  ")).toBe("plex");
		expect(slugLabel("Café Müller")).toBe("cafe-muller");
		expect(slugLabel("日本語")).toBe("");
		expect(slugLabel("x".repeat(100)).length).toBeLessThanOrEqual(40);
		expect(slugLabel("a".repeat(39) + " b")).not.toMatch(/-$/);
	});

	it("explains a name that cannot be used", () => {
		const taken = new Set(["wiki"]);
		expect(labelProblem("nas", taken)).toBeNull();
		expect(labelProblem("", taken)).toMatch(/Choose a name/);
		expect(labelProblem("wiki", taken)).toMatch(/already in use/);
		expect(labelProblem("NAS", taken)).not.toBeNull();
		expect(labelProblem("xn--nas", taken)).not.toBeNull();
		expect(labelProblem("neo", taken)).toMatch(/reserved/);
		expect(labelProblem("a.b", taken)).not.toBeNull();
		expect(labelProblem("a b", taken)).not.toBeNull();
		expect(labelProblem("-a", taken)).not.toBeNull();
		expect(labelProblem("a".repeat(64), taken)).not.toBeNull();
	});
});

describe("describeCheck", () => {
	const base = {
		ip: "192.168.1.50",
		port: 8123,
		scheme: "http" as const,
		hostname: "192.168.1.50",
		resolved: null,
		tcp: "ok" as const,
		certificate: null,
	};

	it("an answering device", () => {
		expect(describeCheck(base)).toMatchObject({ tone: "ok" });
		expect(describeCheck(base).text).toBe(
			"Routes to 192.168.1.50:8123. The device answers.",
		);
	});

	it("names the host a name was resolved from", () => {
		expect(
			describeCheck({
				...base,
				hostname: "nas.local",
				resolved: ["192.168.1.50"],
			}).text,
		).toMatch(/from nas.local/);
	});

	it("a device that does not answer is a warning, not a stop", () => {
		for (const tcp of ["refused", "timeout"] as const) {
			const r = describeCheck({ ...base, tcp });
			expect(r.tone).toBe("warn");
			expect(r.text).toMatch(/does not answer/);
		}
	});

	it("an untrusted certificate suggests accepting a self-signed one, a trusted one does not", () => {
		const https = { ...base, scheme: "https" as const, port: 5001 };
		expect(describeCheck({ ...https, certificate: "untrusted" })).toMatchObject(
			{ tone: "warn", suggestSelfSigned: true },
		);
		expect(
			describeCheck({ ...https, certificate: "trusted" }).suggestSelfSigned,
		).toBe(false);
		expect(
			describeCheck({ ...https, certificate: "unknown" }).suggestSelfSigned,
		).toBe(false);
	});

	it("an https answer says Caddy needs a restart to pick up a CA installed just now, in both verdicts; http says nothing of it", () => {
		const https = { ...base, scheme: "https" as const, port: 5001 };
		for (const certificate of ["trusted", "untrusted"] as const)
			expect(describeCheck({ ...https, certificate }).text).toMatch(
				/restart neo-caddy/,
			);
		expect(
			describeCheck({ ...base, scheme: "http" as const, certificate: null })
				.text,
		).not.toMatch(/neo-caddy/);
		expect(describeCheck({ ...https, certificate: "trusted" }).tone).toBe("ok");
	});
});
