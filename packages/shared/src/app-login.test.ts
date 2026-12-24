import { describe, expect, test } from "vitest";
import {
	ASSISTANT_MINUTES,
	AssistantMinutes,
	AssistantNeedsOwner,
	assistantQuestion,
	BypassPath,
	DEFAULT_LOGIN_POLICY,
	GuestPasskeyRef,
	GuestShortName,
	GuestView,
	LOGIN_LABEL,
	LoginPolicy,
	PersonEmail,
	PersonShortName,
	PersonView,
	RESERVED_SHORT_NAMES,
} from "./app-login.js";
import { ServiceSetAuthInput } from "./desktop.js";
import { DesktopAppRouteInput } from "./desktop-apps.js";
import { FeatureId } from "./features.js";
import { RouteAuth, RouteAuthChoice } from "./gateway.js";
import { InternalAddInput, InternalUpdateInput } from "./publishing.js";
import { WebAddressSetInput } from "./web-address.js";

describe("LoginPolicy", () => {
	test("its defaults ask for a session and nothing else", () => {
		const defaults = {
			require: "session",
			tellApp: false,
			skipLan: false,
			openPaths: [],
		};
		expect(LoginPolicy.parse({})).toEqual(defaults);
		expect(DEFAULT_LOGIN_POLICY).toEqual(defaults);
	});

	test("takes a passkey, the telling, and up to ten open paths", () => {
		const policy = {
			require: "passkey",
			tellApp: true,
			skipLan: false,
			openPaths: Array.from({ length: 10 }, (_, i) => `/share/${i}`),
		};
		expect(LoginPolicy.parse(policy)).toEqual(policy);
		expect(
			LoginPolicy.safeParse({
				openPaths: [...policy.openPaths, "/one-too-many"],
			}).success,
		).toBe(false);
		expect(LoginPolicy.safeParse({ require: "password" }).success).toBe(false);
		expect(LoginPolicy.safeParse({ other: true }).success).toBe(false);
	});

	test("never skips the sign-in on the LAN for an app that is told who signed in: it would see nobody", () => {
		expect(LoginPolicy.safeParse({ skipLan: true }).success).toBe(true);
		expect(
			LoginPolicy.safeParse({ skipLan: true, tellApp: true }).success,
		).toBe(false);
	});
});

describe("BypassPath", () => {
	test.each([
		"/",
		"/api",
		"/api/",
		"/api/*",
		"/s/share-key_1.2~3",
		"/.well-known/openid-configuration",
	])("accepts %s", (path) => {
		expect(BypassPath.safeParse(path).success).toBe(true);
	});

	test.each([
		"",
		"api",
		"/*",
		"/api*",
		"/a/*/b",
		"/a//b",
		"//example.com",
		"/a/../b",
		"/a/./b",
		"/a b",
		"/a?x=1",
		"/a#b",
		"/%2e%2e",
		"/{env.HOME}",
		`/${"a".repeat(200)}`,
	])("refuses %s", (path) => {
		expect(BypassPath.safeParse(path).success).toBe(false);
	});
});

describe("people", () => {
	test("a short name is what an app can use as an account name", () => {
		for (const name of ["owner", "user", "_svc", "a.b-c_1"])
			expect(PersonShortName.safeParse(name).success, name).toBe(true);
		for (const name of ["", "1a", "A", "a b", "a@b", "a".repeat(33)])
			expect(PersonShortName.safeParse(name).success, name).toBe(false);
	});

	test("an e-mail is an e-mail", () => {
		expect(PersonEmail.safeParse("user@example.com").success).toBe(true);
		for (const email of ["", "user", "user@", "user@example.com\r\nX: y"])
			expect(PersonEmail.safeParse(email).success, email).toBe(false);
	});

	test("the view holds no credential of any kind", () => {
		const view = {
			id: "0123456789abcdef0123456789abcdef",
			kind: "guest",
			shortName: "user",
			email: null,
			displayName: "User",
			state: "invited",
		};
		expect(PersonView.parse(view)).toEqual(view);
		expect(PersonView.safeParse({ ...view, passkey: "x" }).success).toBe(false);
		expect(PersonView.safeParse({ ...view, state: "deleted" }).success).toBe(
			false,
		);
	});
});

describe("guests", () => {
	const id = "0123456789abcdef0123456789abcdef";

	test("no guest gets a name an app may treat as special, the owner's rule stays", () => {
		for (const name of RESERVED_SHORT_NAMES) {
			expect(PersonShortName.safeParse(name).success, name).toBe(true);
			expect(GuestShortName.safeParse(name).success, name).toBe(false);
		}
		expect(GuestShortName.safeParse("Admin").success).toBe(false);
		expect(GuestShortName.safeParse("robin").success).toBe(true);
	});

	test("a passkey is removed by the guest's id and its own", () => {
		expect(GuestPasskeyRef.parse({ id, passkey: "pk" })).toEqual({
			id,
			passkey: "pk",
		});
		expect(GuestPasskeyRef.safeParse({ id }).success).toBe(false);
		expect(GuestPasskeyRef.safeParse({ passkey: "pk" }).success).toBe(false);
	});

	test("a removed guest is listed with its state and since when", () => {
		const view = {
			id,
			shortName: "kim",
			email: "kim@example.com",
			displayName: "Kim",
			state: "removed",
			createdAt: 1,
			stateSince: 2,
			apps: [],
			inviteUntil: null,
			passkeys: [],
			sessions: [],
		};
		expect(GuestView.parse(view)).toEqual(view);
		expect(GuestView.safeParse({ ...view, secretHash: "x" }).success).toBe(
			false,
		);
	});
});

describe("the assistant and one app", () => {
	test("the question names app, address and time and says that things can be changed there", () => {
		const asked = {
			name: "Immich",
			host: "immich.lab.example.net",
			minutes: 15,
			unseen: false,
		};
		const text = assistantQuestion(asked);
		for (const part of ["Immich", "immich.lab.example.net", "15 minutes"])
			expect(text).toContain(part);
		expect(text).toMatch(/read and change/);
		expect(text).not.toMatch(/cannot see/);
		expect(assistantQuestion({ ...asked, minutes: 1 })).toContain("1 minute.");
		expect(assistantQuestion({ ...asked, unseen: true })).toMatch(
			/cannot see what/,
		);
	});

	test("a leave lasts at most an hour, and a call without one says what is needed", () => {
		expect(AssistantMinutes.safeParse(ASSISTANT_MINUTES).success).toBe(true);
		for (const minutes of [0, 61, 1.5])
			expect(AssistantMinutes.safeParse(minutes).success, `${minutes}`).toBe(
				false,
			);
		const needed = {
			needsOwner: true,
			route: "aaaaaaaaaaaa",
			name: "Immich",
			host: "immich.lab.example.net",
			maxMinutes: 60,
			reason: "no leave",
		};
		expect(AssistantNeedsOwner.parse(needed)).toEqual(needed);
	});
});

describe("the ground of the feature", () => {
	test("the feature and the reserved name", () => {
		expect(FeatureId.safeParse("app-login").success).toBe(true);
		expect(LOGIN_LABEL).toBe("login");
	});

	test("`login` is a value an address can hold and a caller can choose", () => {
		expect(RouteAuth.safeParse("login").success).toBe(true);
		expect(RouteAuth.safeParse("basic").success).toBe(false);
		for (const auth of ["none", "neo", "login"])
			expect(RouteAuthChoice.safeParse(auth).success, auth).toBe(true);
		expect(RouteAuthChoice.safeParse("basic").success).toBe(false);
	});

	test("every input that sets who may open an address takes `login`", () => {
		const inputs = [
			InternalAddInput.shape.auth,
			InternalUpdateInput.shape.auth,
			WebAddressSetInput.shape.auth,
			ServiceSetAuthInput.shape.auth,
			DesktopAppRouteInput.shape.auth,
		];
		for (const input of inputs)
			expect(input.safeParse("login").success).toBe(true);
		// opening beside an address with a sign-in is asked for by name, and nothing says it for the caller
		const asked = ServiceSetAuthInput.parse({
			routeId: "aaaaaaaaaaaa",
			auth: "none",
		});
		expect(asked.widen).toBeUndefined();
	});
});
