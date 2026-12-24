import { describe, expect, test } from "vitest";
import {
	isSafeNextPath,
	SafeNextPath,
	ServiceApp,
	ServiceOpenInput,
	ServiceSetAuthInput,
} from "./desktop.js";
import { GatewayRoute, ownerRefOf, RouteAuth, RouteOwner } from "./gateway.js";

describe("isSafeNextPath", () => {
	test("a path of the app, with a query or a fragment, is safe", () => {
		for (const next of ["/", "/a", "/a/b?x=1&y=%2F", "/a#frag", "/a//b", "/.x"])
			expect(isSafeNextPath(next), next).toBe(true);
	});

	test("anything a browser could read as another host or a script is not", () => {
		for (const next of [
			"",
			"a",
			"//evil.test",
			"//",
			"/\\evil.test",
			"/\\",
			"https://evil.test",
			"javascript:alert(1)",
			"data:text/html,x",
			"/a\\b",
			"/a\nb",
			"/a\rb",
			"/a\tb",
			"/a\u0000b",
			"/a\u007fb",
			"/é",
			"/日本",
			"/a\u2028b",
			`/${"a".repeat(2048)}`,
		])
			expect(isSafeNextPath(next), JSON.stringify(next)).toBe(false);
		expect(SafeNextPath.safeParse("//x").success).toBe(false);
		expect(SafeNextPath.safeParse("/x").success).toBe(true);
	});
});

describe("desktop schemas", () => {
	test("inputs are strict", () => {
		expect(
			ServiceOpenInput.safeParse({ routeId: "abcdefghijkl" }).success,
		).toBe(true);
		expect(
			ServiceOpenInput.safeParse({ routeId: "abcdefghijkl", next: "/x" })
				.success,
		).toBe(true);
		for (const bad of [
			{ routeId: "short" },
			{ routeId: "ABCDEFGHIJKL" },
			{ routeId: "abcdefghijkl", next: "//x" },
			{ routeId: "abcdefghijkl", extra: 1 },
		])
			expect(ServiceOpenInput.safeParse(bad).success).toBe(false);
		expect(
			ServiceSetAuthInput.safeParse({ routeId: "abcdefghijkl", auth: "all" })
				.success,
		).toBe(false);
	});

	test("a service app has no address of the upstream in it", () => {
		const app = ServiceApp.parse({
			routeId: "abcdefghijkl",
			label: "notes",
			title: "Notes",
			origin: "https://notes.lab.example.test",
			owner: { kind: "stack", name: "notes" },
			auth: "neo",
			frame: "unknown",
			checkedAt: null,
		});
		expect(Object.keys(app).sort()).toEqual([
			"auth",
			"checkedAt",
			"frame",
			"label",
			"origin",
			"owner",
			"routeId",
			"title",
		]);
		expect(ServiceApp.safeParse({ ...app, upstream: {} }).success).toBe(false);
	});
});

describe("route auth and the app owner", () => {
	const route = {
		id: "abcdefghijkl",
		label: "nas",
		listener: "internal",
		owner: { kind: "app", id: "abcdefghijkl" },
		upstream: {
			host: "192.168.1.60",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "any" },
		createdAt: 1,
		updatedAt: 1,
	};

	test("a route without auth is `none`; only none, neo and login exist", () => {
		expect(GatewayRoute.parse(route).auth).toBe("none");
		expect(GatewayRoute.parse({ ...route, auth: "neo" }).auth).toBe("neo");
		expect(GatewayRoute.safeParse({ ...route, auth: "all" }).success).toBe(
			false,
		);
		expect(RouteAuth.options).toEqual(["none", "neo", "login"]);
	});

	test("the app owner id is the 12-character id of its row", () => {
		expect(
			RouteOwner.safeParse({ kind: "app", id: "abcdefghijkl" }).success,
		).toBe(true);
		for (const id of [
			"short",
			"ABCDEFGHIJKL",
			"abcdefghijklm",
			"../etc/passwd",
			"",
		])
			expect(RouteOwner.safeParse({ kind: "app", id }).success, id).toBe(false);
		expect(ownerRefOf({ kind: "app", id: "abcdefghijkl" })).toBe(
			"abcdefghijkl",
		);
		expect(
			RouteOwner.safeParse({ kind: "app", id: "abcdefghijkl", x: 1 }).success,
		).toBe(false);
	});
});
