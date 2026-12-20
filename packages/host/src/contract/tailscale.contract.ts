import { isCidr, isTailscaleIpv4, TailscaleStatus } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { TailscaleDriver } from "../ports.js";

/**
 * Run against every TailscaleDriver adapter. `running` makes a driver that reports a logged-in node, `missing` one whose
 * binary does not exist (both may be the same factory with different seams).
 */
export function runTailscaleContract(
	label: string,
	fixtures: {
		running: () => TailscaleDriver;
		missing: () => TailscaleDriver;
	},
): void {
	describe(`TailscaleDriver contract (${label})`, () => {
		test("status reports installed and a backend state", async () => {
			const status = await fixtures.running().status();
			expect(TailscaleStatus.safeParse(status).success).toBe(true);
			expect(status.installed).toBe(true);
			expect(status.backend).not.toBe("unknown");
		});

		test("a running status has a 100.64/10 ipv4", async () => {
			const status = await fixtures.running().status();
			expect(status.backend).toBe("running");
			expect(status.ipv4).not.toBeNull();
			expect(isTailscaleIpv4(status.ipv4 ?? "")).toBe(true);
			expect(status.dnsName).toMatch(/\.ts\.net$/);
		});

		test("a running status says whether routes are accepted and lists only routes of peers", async () => {
			const status = await fixtures.running().status();
			expect([true, false, null]).toContain(status.acceptRoutes);
			expect(Array.isArray(status.advertisedByPeers)).toBe(true);
			for (const peer of status.advertisedByPeers) {
				expect(peer.routes.length).toBeGreaterThan(0);
			}
		});

		test("a running status lists the routes the host advertises, each approved or waiting", async () => {
			const status = await fixtures.running().status();
			expect(Array.isArray(status.advertised)).toBe(true);
			for (const route of status.advertised) {
				expect(typeof route.approved).toBe("boolean");
				expect(isCidr(route.cidr)).toBe(true);
			}
		});

		test("missing binary is installed:false", async () => {
			const status = await fixtures.missing().status();
			expect(TailscaleStatus.safeParse(status).success).toBe(true);
			expect(status).toMatchObject({
				installed: false,
				backend: "unknown",
				ipv4: null,
			});
		});

		test("status never throws", async () => {
			await expect(fixtures.missing().status()).resolves.toBeDefined();
			await expect(fixtures.running().status()).resolves.toBeDefined();
		});
	});
}
