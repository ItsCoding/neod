import { expect, test } from "vitest";
import { runTailscaleContract } from "../contract/tailscale.contract.js";
import { createHost } from "../index.js";
import { createMockHelper } from "./helper.js";
import {
	createMockAdvertisedRoutes,
	createMockTailscale,
} from "./tailscale.js";

runTailscaleContract("mock", {
	running: () => createMockTailscale(),
	missing: () =>
		createMockTailscale({
			status: {
				installed: false,
				backend: "unknown",
				ipv4: null,
				ipv6: null,
				dnsName: null,
				tailnet: null,
				version: null,
			},
		}),
});

test("the mock seed is a running node at 100.64.0.7 in example-tailnet.ts.net", async () => {
	expect(await createMockTailscale().status()).toMatchObject({
		backend: "running",
		ipv4: "100.64.0.7",
		tailnet: "example-tailnet.ts.net",
	});
});

test("the mock takes overrides", async () => {
	expect(
		await createMockTailscale({
			status: { backend: "needs-login", ipv4: null },
		}).status(),
	).toMatchObject({ backend: "needs-login", ipv4: null });
});

test("routes set through the mock helper show in the status: approved, except /28 ones", async () => {
	const routes = createMockAdvertisedRoutes();
	const tailscale = createMockTailscale({ routes });
	const helper = createMockHelper({ tailscaleRoutes: routes });
	expect((await tailscale.status()).advertised).toEqual([]);
	await helper.call("tailscale.routes.set", {
		routes: ["192.168.1.20/32", "192.168.1.48/28"],
	});
	expect((await tailscale.status()).advertised).toEqual([
		{ cidr: "192.168.1.20/32", approved: true, problem: null },
		{ cidr: "192.168.1.48/28", approved: false, problem: null },
	]);
	await helper.call("tailscale.routes.set", { routes: [] });
	expect((await tailscale.status()).advertised).toEqual([]);
});

test("createHost shares one route store between the mock helper and the mock Tailscale, also for an explicit undefined or an own store", async () => {
	const own = createMockAdvertisedRoutes();
	for (const mockHelper of [
		undefined,
		{ tailscaleRoutes: undefined },
		{ tailscaleRoutes: own },
	]) {
		const host = createHost({ NEO_HOST: "mock" }, { mockHelper });
		await host.helper.call("tailscale.routes.set", {
			routes: ["192.168.1.20/32"],
		});
		expect((await host.tailscale.status()).advertised).toEqual([
			{ cidr: "192.168.1.20/32", approved: true, problem: null },
		]);
	}
	expect(own.get()).toEqual(["192.168.1.20/32"]);
});

test("the mock helper refuses what the real one refuses and keeps the old list", async () => {
	const routes = createMockAdvertisedRoutes(["192.168.1.20/32"]);
	const helper = createMockHelper({ tailscaleRoutes: routes });
	for (const bad of [
		["8.8.8.8/32"],
		["0.0.0.0/0"],
		["192.168.1.1/24"],
		["192.168.1.20/32", "192.168.1.20/32"],
	])
		await expect(
			helper.call("tailscale.routes.set", { routes: bad }),
		).rejects.toMatchObject({ code: "INVALID" });
	expect(routes.get()).toEqual(["192.168.1.20/32"]);
});
