import { expect, test } from "vitest";
import { runGatewayContract } from "../contract/gateway.contract.js";
import {
	createMockAddresses,
	createMockCaddy,
	createMockUnits,
	MOCK_CADDY_BOOTSTRAP,
} from "./caddy.js";
import { createMockTailscale } from "./tailscale.js";

runGatewayContract("mock", {
	up: () => createMockCaddy(),
	down: () => createMockCaddy({ running: false }),
});

test("the mock starts with the bootstrap and records its loads", async () => {
	const caddy = createMockCaddy();
	expect(await caddy.config()).toEqual(MOCK_CADDY_BOOTSTRAP);
	await caddy.load({ a: 1 });
	await caddy.load({ a: 1 }, { force: true });
	expect(caddy.loads.map((l) => l.force)).toEqual([false, true]);
});

test("the mock units refuse a unit that is not a gateway unit", async () => {
	const units = createMockUnits();
	await expect(units.start("ssh.service" as never)).rejects.toMatchObject({
		code: "INVALID",
	});
	expect(await units.isActive("neo-caddy.service")).toBe(false);
	await units.start("neo-caddy.service");
	expect(await units.isActive("neo-caddy.service")).toBe(true);
	await units.stop("neo-caddy.service");
	expect(await units.isActive("neo-caddy.service")).toBe(false);
});

test("mock addresses: the click dummy LAN address and the mock tailscale address", async () => {
	const tailscale = createMockTailscale();
	const addresses = createMockAddresses({ tailscale });
	expect(await addresses.lan()).toBe("192.168.1.20");
	expect(await addresses.lanCidr()).toBe("192.168.1.0/24");
	expect(await addresses.tailscale()).toBe("100.64.0.7");
	const loggedOut = createMockAddresses({
		tailscale: createMockTailscale({
			status: { backend: "needs-login", ipv4: null },
		}),
	});
	expect(await loggedOut.tailscale()).toBeNull();
});
