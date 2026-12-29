import { expect, test } from "vitest";
import { wantedHere, wantedOn } from "./wanted.js";

test("the features say whether their service should run", () => {
	const wanted = wantedHere({
		dns: { wanted: (mode) => mode === "lan" },
		cloudflare: { tunnelWanted: () => null },
		dockerHeld: () => null,
	});
	expect(wanted("dns-lan")).toBe(true);
	expect(wanted("dns-ts")).toBe(false);
	expect(wanted("cloudflared")).toBeNull();
	expect(wanted("docker")).toBe(true);
	expect(wanted("caddy")).toBe(true);
});

test("a feature that is not there says nothing, and a Docker that is held back is no fault", () => {
	const wanted = wantedHere({ dockerHeld: () => "The disk is away" });
	for (const service of [
		"dns-lan",
		"dns-ts",
		"cloudflared",
		"docker",
		"docker-firewall",
	] as const)
		expect(wanted(service), service).toBeNull();
});

test("a box without Docker by choice is told from one whose Docker does not answer", () => {
	expect(wantedOn({}, "docker")).toBeNull();
	expect(wantedOn({ docker: null }, "docker")).toBe(true);
	expect(wantedOn({ docker: null }, "docker-firewall")).toBe(true);
	expect(wantedOn({}, "helper")).toBe(true);
	expect(wantedOn({}, "tailscaled")).toBeNull();
});
