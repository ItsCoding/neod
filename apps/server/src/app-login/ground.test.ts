import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson, gatewayRoute, stack, stackExposure } from "../db/schema.js";
import { labelHolders } from "../gateway/routes.js";
import { featuresWithAppLogin, nameOwnerPerson } from "./ground.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function db() {
	const d = openDb(":memory:");
	cleanup.push(() => d.$client.close());
	runMigrations(d);
	return d;
}

const route = (d: ReturnType<typeof db>, label: string) =>
	d
		.insert(gatewayRoute)
		.values({
			id: "routerouter1",
			label,
			ownerKind: "stack",
			ownerRef: "wiki",
			ownerSlot: "",
			listener: "internal",
			upstream: {},
			access: { kind: "any" },
			createdAt: 1,
			updatedAt: 1,
		})
		.run();

describe("the name of the sign-in host", () => {
	test("is taken for every new address while the feature is on", () => {
		const d = db();
		featuresWithAppLogin(d, ["gateway", "app-login"]);
		expect(labelHolders(d, "login")).toEqual([
			{ source: "reserved", owner: { kind: "app", id: "neod-sign-in" } },
		]);
		expect(labelHolders(d, "logins")).toEqual([]);
	});

	test("is free without the feature", () => {
		const d = db();
		featuresWithAppLogin(d, ["gateway"]);
		expect(labelHolders(d, "login")).toEqual([]);
	});

	test("is not taken while an app holds it and the feature stays off", () => {
		const d = db();
		route(d, "login");
		featuresWithAppLogin(d, ["gateway", "app-login"]);
		expect(labelHolders(d, "login").map((h) => h.source)).toEqual(["route"]);
	});
});

describe("featuresWithAppLogin", () => {
	test("leaves the list alone without the feature, whatever holds the name", () => {
		const d = db();
		route(d, "login");
		expect(featuresWithAppLogin(d, ["home", "gateway"])).toEqual({
			features: ["home", "gateway"],
			warning: null,
		});
	});

	test("leaves it on while the name `login` is free", () => {
		const d = db();
		route(d, "logins");
		expect(featuresWithAppLogin(d, ["gateway", "app-login"])).toEqual({
			features: ["gateway", "app-login"],
			warning: null,
		});
	});

	test("switches it off and says who holds the name; nothing is renamed", () => {
		const d = db();
		route(d, "login");
		const result = featuresWithAppLogin(d, ["gateway", "app-login"]);
		expect(result.features).toEqual(["gateway"]);
		expect(result.warning).toBe(
			'Signing in to apps with neod stays off: the name "login" is already used by the stack wiki. Give that address another name and restart neod.',
		);
		expect(d.select().from(gatewayRoute).all()[0]?.label).toBe("login");
	});

	test("also for a stack's name that has no route", () => {
		const d = db();
		d.insert(stack)
			.values({
				id: "st1",
				name: "notes",
				sourceKind: "inline",
				source: {},
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: [],
				limits: {},
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		d.insert(stackExposure)
			.values({
				id: "exp1",
				stackId: "st1",
				label: "login",
				service: "web",
				port: 80,
				access: { kind: "any" },
				updatedAt: 1,
			})
			.run();
		expect(featuresWithAppLogin(d, ["app-login"])).toMatchObject({
			features: [],
			warning: expect.stringContaining("the stack notes"),
		});
	});
});

describe("sign-in for apps from outside", () => {
	test("stays on with app-login", () => {
		const list = ["gateway", "app-login", "app-login.provider"] as const;
		expect(featuresWithAppLogin(db(), [...list])).toEqual({
			features: list,
			warning: null,
		});
	});

	test("without app-login it is off and says why", () => {
		const result = featuresWithAppLogin(db(), [
			"gateway",
			"app-login.provider",
		]);
		expect(result.features).toEqual(["gateway"]);
		expect(result.warning).toContain("app-login.provider");
		expect(result.warning).toContain("needs app-login");
	});

	test("goes with app-login when that stays off for its name", () => {
		const d = db();
		route(d, "login");
		const result = featuresWithAppLogin(d, [
			"gateway",
			"app-login",
			"app-login.provider",
		]);
		expect(result.features).toEqual(["gateway"]);
		expect(result.warning).toContain("already used");
		expect(result.warning).toContain("app-login.provider");
	});
});

describe("nameOwnerPerson", () => {
	const owner = (d: ReturnType<typeof db>) =>
		d.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();

	test("takes the install's login user, once", () => {
		const d = db();
		nameOwnerPerson(d, "user", 5);
		expect(owner(d)).toMatchObject({ shortName: "user", updatedAt: 5 });
		nameOwnerPerson(d, "other", 9);
		expect(owner(d)).toMatchObject({ shortName: "user", updatedAt: 5 });
	});

	test("stays `owner` without a login user, or with one that cannot be a short name", () => {
		const d = db();
		for (const name of [undefined, "", "Domain\\User", "9lives"])
			nameOwnerPerson(d, name, 5);
		expect(owner(d)).toMatchObject({ shortName: "owner", updatedAt: 0 });
		// a later start that knows a usable one still sets it
		nameOwnerPerson(d, "user", 7);
		expect(owner(d)).toMatchObject({ shortName: "user", updatedAt: 7 });
	});

	test("never takes a name a guest holds", () => {
		const d = db();
		d.insert(appPerson)
			.values({
				id: "g1",
				kind: "guest",
				shortName: "User",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		nameOwnerPerson(d, "user", 5);
		expect(owner(d)).toMatchObject({ shortName: "owner", updatedAt: 0 });
	});
});
