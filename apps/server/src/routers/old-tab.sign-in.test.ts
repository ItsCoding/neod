import { rmSync } from "node:fs";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import type { Context } from "../context.js";
import { appPublic, publicHostname } from "../db/schema.js";
import { AppTargets } from "../desktop/app-target.js";
import { DesktopApps } from "../desktop/apps.js";
import { DesktopServices } from "../desktop/service.js";
import { Gateway } from "../gateway/service.js";
import { Publishing } from "../publishing/service.js";
import { ProxyIpam } from "../stacks/ipam.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { appRouter } from "./index.js";

// A tab loaded before this release knows "neo or none" only. What it sends for an address that asks for sign-in with neod
// is refused, says to reload, and asks for no password.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const PROXY = "172.30.0.0/16";
const LAN = "172.29.0.0/16";

let h: StackHarness;
let fake: FakeCloudflare;
let gateway: Gateway;
let publishing: Publishing;
let apps: DesktopApps;
let desktop: DesktopServices;
let off: () => void;
/** The session's password step, spent by the first call that takes it. */
let confirmed: boolean;

beforeEach(async () => {
	h = stackHarness();
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	gateway = new Gateway({
		db: h.db,
		clock: () => h.now.value,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		appLoginSocket: "/run/neo/app-login.sock",
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(h.dirs.base, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => ({
			issuer: "Test CA",
			notAfter: h.now.value + 90 * 86_400_000,
			sans: ["*.lab.example.test"],
		}),
	});
	await gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	publishing = new Publishing({
		db: h.db,
		stacks: h.service,
		gateway,
		ipam: new ProxyIpam(h.db, PROXY),
		docker: h.host.docker,
		clock: () => h.now.value,
		proxySubnet: PROXY,
		lanSubnet: LAN,
		lanIp: () => "192.168.1.2",
		tunnel: { port: 8444, ingressPort: 8091 },
		machines: { byId: () => undefined },
		onError: () => {},
	});
	publishing.start();
	const targets = new AppTargets({
		ownAddresses: () => ["192.168.1.2"],
		interfaces: () => [
			{ name: "eth0", address: "192.168.1.2", cidr: "192.168.1.2/24" },
		],
		resolve4: async () => {
			throw new Error("ENOTFOUND");
		},
	});
	off = targets.register(gateway);
	apps = new DesktopApps({
		db: h.db,
		clock: () => h.now.value,
		gateway,
		targets,
		stacks: { list: () => [], services: async () => [] },
		lanIp: () => "192.168.1.2",
		probe: async () => ({ tcp: "ok", certificate: null }),
	});
	desktop = new DesktopServices({
		gateway,
		grants: { revokeRoute: () => {} } as never,
		clock: () => h.now.value,
		stackName: (id) => h.service.store.byId(id)?.name,
		machineName: () => undefined,
		setStackAuth: (id, slot, auth) => publishing.setAuth(id, slot, auth),
	});
	confirmed = true;
});
afterEach(async () => {
	off();
	publishing.stop();
	gateway.stop();
	await fake.close();
	await h.close();
	rmSync(h.dirs.base, { recursive: true, force: true });
});

const api = () =>
	appRouter.createCaller({
		session: { id: "s1", ownerId: "owner", expiresAt: h.now.value + 3_600_000 },
		ip: "10.0.0.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		services: {
			gateway,
			stacks: h.service,
			publishing,
			desktopApps: apps,
			desktop,
		},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			config: {
				features: ["gateway", "app-login", "desktop", "desktop.services"],
			},
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);

/** A refusal of the input that says what a tab without the sign-in settings has to do. */
async function refusedWithReload(call: Promise<unknown>, what: string) {
	const error = await call.then(
		() => null,
		(e: Error & { cause?: { code?: string } }) => e,
	);
	expect(error?.message, what).toContain(
		"Reload neod and change it under Sign-in",
	);
	// where the feature is off there are no such settings, and the message says so and what works there
	expect(error?.message, what).toMatch(
		/Sign-in, which is there while the feature app-login is on.+`sudo neo /,
	);
	expect(error?.cause?.code, what).toBe("INVALID");
}

/** A deployed stack with a name that asks for sign-in with neod. */
async function stackName() {
	await h.service.create(
		inlineInput("blog", {
			compose:
				"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n",
		}),
	);
	await publishing.addInternal({
		name: "blog",
		label: "blog",
		service: "web",
		port: 8080,
		auth: "login",
	} as never);
	// not the id `inlineInput` creates with: the same one would be taken for the same operation
	const { jobId } = await h.service.deploy({
		name: "blog",
		opId: "00000000-0000-4000-8000-0000000000de",
		acknowledge: [],
	});
	await h.jobs.ended(jobId as string);
	await waitFor(
		() => gateway.routes().some((r) => r.label === "blog"),
		"the route",
		20_000,
	);
	const route = gateway.routes().find((r) => r.label === "blog");
	const id = (await publishing.get("blog")).internal[0]?.id as string;
	return { routeId: route?.id as string, id };
}

const authOf = (label: string) =>
	gateway.routes().find((r) => r.label === label)?.auth;

describe("what a tab from before the sign-in sends", {
	timeout: 30_000,
}, () => {
	test("the name dialog's save cannot open it", async () => {
		const { id } = await stackName();
		for (const auth of ["none", "neo"] as const)
			await refusedWithReload(
				api().stacks.publishing.updateInternal({
					name: "blog",
					id,
					label: "blog",
					service: "web",
					port: 8080,
					auth,
				}),
				auth,
			);
		expect(authOf("blog")).toBe("login");
		// a refusal asks for no password
		expect(confirmed).toBe(true);
	});

	test("the desktop switch cannot open it", async () => {
		const { routeId } = await stackName();
		await refusedWithReload(
			api().desktop.services.setAuth({ routeId, auth: "neo" }),
			"neo",
		);
		await expect(
			api().desktop.services.setAuth({ routeId, auth: "none" }),
		).rejects.toBeDefined();
		expect(authOf("blog")).toBe("login");
		expect(confirmed).toBe(true);
	});

	test("the desktop switch does not open an address beside a public name that tells the app", async () => {
		const { routeId } = await stackName();
		// the sign-in is gone on the server, the public name still tells
		const owner = gateway.routes().find((r) => r.id === routeId)?.owner;
		if (owner?.kind !== "stack") throw new Error("not a stack's address");
		await publishing.setAuth(owner.id, owner.slot ?? "", "neo", {
			widen: true,
		});
		h.db
			.insert(publicHostname)
			.values({
				id: "p-told",
				stackId: h.service.store.byName("blog")?.id ?? "",
				kind: "stack",
				service: "web",
				port: 8080,
				hostname: "blog.example.test",
				zone: "example.test",
				access: { mode: "access", emails: ["sam@example.com"] },
				createdAt: 1,
			})
			.run();
		h.db
			.insert(appPublic)
			.values({ hostnameId: "p-told", tellApp: true })
			.run();
		await expect(
			api().desktop.services.setAuth({ routeId, auth: "none" }),
		).rejects.toThrow(/may treat a visitor as its owner.*widen: true/s);
		confirmed = true;
		await api().desktop.services.setAuth({
			routeId,
			auth: "none",
			widen: true,
		});
		expect(confirmed).toBe(false);
	});

	test("the app dialog cannot narrow or open it", async () => {
		const address = {
			label: "nas",
			auth: "neo" as const,
			access: { kind: "any" as const },
			tlsInsecure: false,
		};
		const app = await api().desktop.apps.create({
			title: "NAS",
			url: "http://192.168.1.50:5000",
			route: address,
		});
		const routeId = gateway.routes().find((r) => r.label === "nas")
			?.id as string;
		await gateway.setRouteAuth(routeId, "login");
		for (const auth of ["neo", "none"] as const)
			await expect(
				api().desktop.apps.update({
					id: app.id,
					title: "NAS",
					route: { ...address, auth },
				}),
				auth,
			).rejects.toBeDefined();
		expect(authOf("nas")).toBe("login");
		expect(confirmed).toBe(true);
	});
});
