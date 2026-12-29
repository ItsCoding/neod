import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import {
	type GatewayRoute,
	MAX_WEB_ADDRESSES,
	type Machine,
	NeoError,
	type RouteOwner,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { giveAccess, guestsOf } from "../app-login/guest-access.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson, audit } from "../db/schema.js";
import { Gateway } from "../gateway/service.js";
import {
	machineUpstreamCheck,
	WebAddressService,
} from "../machines/web-address.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const OP = "11111111-1111-4111-8111-111111111111";

let dir: string;
let fake: FakeCloudflare;
let gateway: Gateway;
let db: ReturnType<typeof openDb>;
let features: string[];
let csrfOk: boolean;
/** The owner confirmed with their password, and no call has used it up yet. */
let confirmed: boolean;
let machine: Partial<Machine>;
let deleted: string[];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-webaddr-router-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	gateway = new Gateway({
		db,
		clock: () => 1_800_000_000_000,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		appLoginSocket: "/run/neo/app-login.sock",
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => ({
			issuer: "Test CA",
			notAfter: 1_800_000_000_000 + 90 * 86_400_000,
			sans: ["*.lab.example.test"],
		}),
	});
	gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
	await gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	features = ["machines", "gateway", "machines.web-address"];
	csrfOk = true;
	confirmed = false;
	deleted = [];
	machine = {
		id: UUID,
		name: "dev-box",
		state: "running",
		ip: "192.168.122.41",
	};
});
afterEach(async () => {
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

function context(): Context {
	const list = () => [machine as Machine];
	const machines = {
		list,
		record: () => {},
		originals: { get: () => null },
		places: { readyFor: async () => {} },
		driver: {
			get: async () => null,
			deleteMachine: async (n: string) => void deleted.push(n),
		},
		run: async (
			_n: string,
			_op: string,
			_id: string,
			fn: () => Promise<void>,
		) => fn(),
	};
	return {
		session: { id: "s1", ownerId: "owner" },
		ip: "10.0.0.9",
		network: "lan",
		peer: "192.168.1.20",
		origin: "http://192.168.1.5:8080",
		services: {
			gateway,
			machines,
			webAddress: features.includes("machines.web-address")
				? new WebAddressService({
						db,
						gateway,
						machines: list,
						clock: () => 1_800_000_000_000,
					})
				: undefined,
		},
		deps: {
			db,
			clock: () => 1_800_000_000_000,
			config: { features },
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const caller = () => appRouter.createCaller(context());
const SET = {
	name: "dev-box",
	label: "dev",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
	opId: OP,
};

describe("machines.webAddress", () => {
	test("set, get, list, verify and remove through the router", async () => {
		const c = caller();
		expect(await c.machines.webAddress.get({ name: "dev-box" })).toEqual([]);
		const set = await c.machines.webAddress.set(SET);
		expect(set.url).toBe("https://dev.lab.example.test");
		expect(set.slot).toMatch(/^[0-9a-f]{12}$/);
		expect(await c.machines.webAddress.list()).toHaveLength(1);
		expect(await c.machines.webAddress.get({ name: "dev-box" })).toEqual([set]);
		// the probe itself is the gateway's (and tested there); here only that the route of this machine is the one asked
		const verifyRoute = vi.spyOn(gateway, "verifyRoute").mockResolvedValue({
			at: 1,
			upstream: "ok",
			gateway: { status: 200, ms: 3 },
			certificate: "ok",
			message: "The name works",
		});
		const check = await c.machines.webAddress.verify({
			name: "dev-box",
			slot: set.slot,
		});
		expect(check.message).toBe("The name works");
		expect(verifyRoute).toHaveBeenCalledWith(gateway.routes()[0]?.id);
		await c.machines.webAddress.remove({
			name: "dev-box",
			slot: set.slot,
			opId: OP,
		});
		expect(gateway.routes()).toEqual([]);
	});

	test("several addresses: two are listed, one slot is changed, a foreign slot is NOT_FOUND, remove takes one, the 11th is refused", async () => {
		const c = caller();
		const a = await c.machines.webAddress.set(SET);
		const b = await c.machines.webAddress.set({
			...SET,
			label: "second",
			port: 3001,
		});
		expect(a.slot).not.toBe(b.slot);
		expect((await c.machines.webAddress.list()).map((e) => e.label)).toEqual([
			"dev",
			"second",
		]);
		const moved = await c.machines.webAddress.set({
			...SET,
			slot: a.slot,
			port: 4000,
		});
		expect(moved).toMatchObject({ slot: a.slot, port: 4000 });
		expect(
			(await c.machines.webAddress.get({ name: "dev-box" })).find(
				(e) => e.slot === b.slot,
			)?.port,
		).toBe(3001);
		await expect(
			c.machines.webAddress.set({ ...SET, slot: "nosuchslot01", label: "x" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.machines.webAddress.remove({
				name: "dev-box",
				slot: "nosuchslot01",
				opId: OP,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.machines.webAddress.remove({
			name: "dev-box",
			slot: a.slot,
			opId: OP,
		});
		expect(
			(await c.machines.webAddress.get({ name: "dev-box" })).map((e) => e.slot),
		).toEqual([b.slot]);
		for (let i = 0; i < MAX_WEB_ADDRESSES - 1; i++)
			await c.machines.webAddress.set({
				...SET,
				label: `more${i}`,
				port: 5000 + i,
			});
		await expect(
			c.machines.webAddress.set({ ...SET, label: "too-many", port: 6000 }),
		).rejects.toThrow(/10/);
	});

	test("auth: a new web address is open (none); `neo` makes it desktop-only; saving again without auth keeps the choice", async () => {
		const c = caller();
		const first = await c.machines.webAddress.set(SET);
		expect(first.auth).toBe("none");
		const desktopOnly = await c.machines.webAddress.set({
			...SET,
			slot: first.slot,
			auth: "neo",
		});
		expect(desktopOnly.auth).toBe("neo");
		expect(gateway.routes()[0]?.auth).toBe("neo");
		// moving the port without saying `auth` never widens it
		const moved = await c.machines.webAddress.set({
			...SET,
			slot: first.slot,
			port: 3001,
		});
		expect(moved).toMatchObject({ port: 3001, auth: "neo" });
		expect((await c.machines.webAddress.list())[0]?.auth).toBe("neo");
		const widened = await c.machines.webAddress.set({
			...SET,
			slot: first.slot,
			auth: "none",
		});
		expect(widened.auth).toBe("none");
		await expect(
			c.machines.webAddress.set({ ...SET, auth: "all" as never }),
		).rejects.toBeDefined();
	});

	test("auth: `login` stays through a rename, a move and an old tab that knows only open or desktop-only", async () => {
		const c = caller();
		const first = await c.machines.webAddress.set({ ...SET, auth: "login" });
		expect(first.auth).toBe("login");
		for (const auth of ["none", "neo"] as const)
			await expect(
				c.machines.webAddress.set({ ...SET, slot: first.slot, auth }),
			).rejects.toThrow(/sign-in with neod/);
		const moved = await c.machines.webAddress.set({
			...SET,
			slot: first.slot,
			label: "renamed",
			port: 3001,
		});
		expect(moved).toMatchObject({ label: "renamed", auth: "login" });
		expect(gateway.routes()).toMatchObject([
			{ label: "renamed", auth: "login" },
		]);
	});

	/** A desktop-only web address of the machine that a guest was given. */
	const withGuest = async () => {
		features = ["machines", "gateway", "machines.web-address", "app-login"];
		const c = caller();
		const made = await c.machines.webAddress.set({ ...SET, auth: "neo" });
		db.insert(appPerson)
			.values({
				id: "guest",
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		giveAccess(db, 1, "guest", gateway.routes()[0] as GatewayRoute, {});
		return { c, slot: made.slot };
	};

	test("auth: a desktop-only address with guests takes `login` with `widen` and the password", async () => {
		const { c, slot } = await withGuest();
		const change = (widen?: boolean) =>
			c.machines.webAddress.set({
				...SET,
				slot,
				label: "renamed",
				auth: "login",
				...(widen ? { widen } : {}),
			});
		await expect(change()).rejects.toThrow(
			/the guests you gave this address get in.*widen: true/s,
		);
		await expect(change(true)).rejects.toThrow(/Confirm with your password/);
		expect(gateway.routes()).toMatchObject([{ label: "dev", auth: "neo" }]);
		confirmed = true;
		await expect(change(true)).resolves.toMatchObject({
			slot,
			label: "renamed",
			auth: "login",
		});
		expect(confirmed).toBe(false);
		expect(gateway.routes()).toMatchObject([
			{ label: "renamed", auth: "login" },
		]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("gateway.route.sign-in login widened");
	});

	test("auth: an address with the sign-in is removed with `widen` and the password, and its guests go", async () => {
		const { c, slot } = await withGuest();
		confirmed = true;
		await c.machines.webAddress.set({
			...SET,
			slot,
			auth: "login",
			widen: true,
		});
		const owner = gateway.routes()[0]?.owner as RouteOwner;
		expect(guestsOf(db, owner)).toEqual(["guest"]);
		const remove = (widen?: boolean) =>
			c.machines.webAddress.remove({
				name: "dev-box",
				slot,
				opId: OP,
				...(widen ? { widen } : {}),
			});
		await expect(remove()).rejects.toThrow(
			"dev asks for sign-in with neod, and an address made after it would be open. Send widen: true (your password is asked), or leave it as it is.",
		);
		await expect(remove(true)).rejects.toThrow(/Confirm with your password/);
		expect(gateway.routes()).toMatchObject([{ label: "dev", auth: "login" }]);
		confirmed = true;
		await expect(remove(true)).resolves.toEqual({ ok: true });
		expect(confirmed).toBe(false);
		expect(gateway.routes()).toEqual([]);
		expect(guestsOf(db, owner)).toEqual([]);
	});
	test("auth: on another port the guests go with the old app, so no password is asked", async () => {
		const { c, slot } = await withGuest();
		await c.machines.webAddress.set({
			...SET,
			slot,
			port: 3001,
			auth: "login",
		});
		expect(gateway.routes()).toMatchObject([{ auth: "login" }]);
		expect(guestsOf(db, gateway.routes()[0]?.owner as RouteOwner)).toEqual([]);
	});

	test("the feature off: every call is refused and no route is made", async () => {
		features = ["machines", "gateway"];
		await expect(caller().machines.webAddress.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		await expect(caller().machines.webAddress.set(SET)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(gateway.routes()).toEqual([]);
	});

	test("set and remove need a CSRF token", async () => {
		csrfOk = false;
		await expect(caller().machines.webAddress.set(SET)).rejects.toBeDefined();
		await expect(
			caller().machines.webAddress.remove({
				name: "dev-box",
				slot: "abcdef012345",
				opId: OP,
			}),
		).rejects.toBeDefined();
		expect(gateway.routes()).toEqual([]);
	});

	test("a hostile label is refused by the input schema", async () => {
		for (const label of ["{file./etc/passwd}", "a.b", "neo"])
			await expect(
				caller().machines.webAddress.set({ ...SET, label }),
			).rejects.toBeDefined();
		expect(gateway.routes()).toEqual([]);
	});

	test("deleting the machine removes its route", async () => {
		const c = caller();
		await c.machines.webAddress.set(SET);
		expect(gateway.routes()).toHaveLength(1);
		await c.machines.delete({ name: "dev-box", deleteDisks: true, opId: OP });
		expect(deleted).toEqual(["dev-box"]);
		expect(gateway.routes()).toEqual([]);
	});
});
