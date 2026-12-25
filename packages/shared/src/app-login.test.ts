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
	KeyRotate,
	KeyRotated,
	LOGIN_LABEL,
	LoginPolicy,
	OwnerDetails,
	openings,
	PersonEmail,
	PersonShortName,
	PersonView,
	PHONE_PATHS,
	RESERVED_SHORT_NAMES,
	type Reach,
	SignInAddress,
	SignInList,
	SignInSet,
	VisitorCheck,
	VisitorProbe,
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

const login = (change: Partial<LoginPolicy> = {}): Reach => ({
	auth: "login",
	policy: { ...DEFAULT_LOGIN_POLICY, ...change },
});
const open: Reach = { auth: "none", policy: null };
const desktop: Reach = { auth: "neo", policy: null };

describe("openings say what gets in more", () => {
	test.each([
		["off the sign-in to everyone", login(), open],
		["off the sign-in to desktop-only", login(), desktop],
		["desktop-only to everyone", desktop, open],
		["a passkey no longer asked", login({ require: "passkey" }), login()],
		["the home network passes", login(), login({ skipLan: true })],
		["a new open path", login(), login({ openPaths: ["/api/*"] })],
		[
			"a wider open path",
			login({ openPaths: ["/api/x"] }),
			login({ openPaths: ["/api/*"] }),
		],
		[
			"another open path for one that goes",
			login({ openPaths: ["/a"] }),
			login({ openPaths: ["/b"] }),
		],
		[
			"desktop-only to a sign-in the home network skips",
			desktop,
			login({ skipLan: true }),
		],
		[
			"desktop-only to a sign-in with an open path",
			desktop,
			login({ openPaths: ["/api/*"] }),
		],
	] as [string, Reach, Reach][])("%s", (_name, before, after) => {
		expect(openings(before, after)).not.toEqual([]);
	});

	test.each([
		["open to the sign-in, however lenient", open, login({ skipLan: true })],
		["desktop-only to the plain sign-in", desktop, login()],
		["a passkey asked", login(), login({ require: "passkey" })],
		["the home network asked again", login({ skipLan: true }), login()],
		[
			"an open path under one that stays",
			login({ openPaths: ["/api/*"] }),
			login({ openPaths: ["/api/x", "/api/v2/*"] }),
		],
		[
			"fewer open paths",
			login({ openPaths: ["/a", "/b"] }),
			login({ openPaths: ["/a"] }),
		],
		["telling the app", login(), login({ tellApp: true })],
		["open staying open", open, open],
		["open to desktop-only", open, desktop],
		["the sign-in unchanged", login(), login()],
	] as [string, Reach, Reach][])("not: %s", (_name, before, after) => {
		expect(openings(before, after)).toEqual([]);
	});
});

describe("the presets for apps on phones", () => {
	test("the phone presets are valid paths", () => {
		for (const [name, paths] of Object.entries(PHONE_PATHS)) {
			for (const path of paths)
				expect(BypassPath.safeParse(path).success, `${name} ${path}`).toBe(
					true,
				);
			expect(LoginPolicy.safeParse({ openPaths: [...paths] }).success).toBe(
				true,
			);
		}
	});
});

describe("an address as the screens show it", () => {
	const address = {
		id: "aaaaaaaaaaaa",
		label: "nas",
		auth: "none",
		policy: null,
		ports: { seen: false, direct: [] },
		portsConfirmed: false,
		identity: "off",
		host: "nas.lab.example.com",
		owner: { kind: "app", id: "nasappnasapp" },
		live: true,
		runs: "none",
		clientId: null,
		guests: ["b".repeat(32)],
	};

	test("a Save may name the whole set of an address's guests", () => {
		const set = { id: "aaaaaaaaaaaa", auth: "login" };
		expect(SignInSet.parse({ ...set, guests: [] }).guests).toEqual([]);
		expect(SignInSet.parse(set).guests).toBeUndefined();
		for (const guests of [["robin"], Array(51).fill("b".repeat(32))])
			expect(SignInSet.safeParse({ ...set, guests }).success).toBe(false);
	});

	test("is the settings of the address and how the gateway runs it", () => {
		expect(SignInAddress.parse(address)).toEqual(address);
		expect(
			SignInList.parse({ keysUrl: null, addresses: [address] }),
		).toBeDefined();
		expect(SignInAddress.safeParse({ ...address, secret: "x" }).success).toBe(
			false,
		);
		const { live: _, ...less } = address;
		expect(SignInAddress.safeParse(less).success).toBe(false);
	});

	test("a check says what each path got from each address", () => {
		const probe = {
			from: "tailscale",
			path: "/api/",
			status: 200,
			outcome: "app",
		};
		expect(VisitorProbe.parse(probe)).toEqual(probe);
		expect(VisitorProbe.safeParse({ ...probe, from: "wan" }).success).toBe(
			false,
		);
		expect(
			VisitorCheck.safeParse({
				at: 1,
				status: 200,
				to: null,
				outcome: "app",
				message: "m",
				probes: [probe],
			}).success,
		).toBe(true);
	});
});

describe("the owner's details and the pass key", () => {
	test("the details are a short name, an e-mail or none, and a name", () => {
		const details = {
			shortName: "sam",
			email: "sam@example.com",
			displayName: "Sam",
		};
		expect(OwnerDetails.parse(details)).toEqual(details);
		expect(OwnerDetails.safeParse({ ...details, email: null }).success).toBe(
			true,
		);
		for (const bad of [
			{ ...details, email: "" },
			{ ...details, email: "not an address" },
			{ ...details, shortName: "Sam" },
			{ ...details, displayName: "x".repeat(101) },
			{ ...details, password: "x" },
		])
			expect(OwnerDetails.safeParse(bad).success, JSON.stringify(bad)).toBe(
				false,
			);
	});

	test("a new key is asked for at once or not, and answers from when it signs", () => {
		expect(KeyRotate.parse({ immediately: true })).toEqual({
			immediately: true,
		});
		expect(KeyRotate.safeParse({}).success).toBe(false);
		expect(KeyRotated.parse({ signsFrom: 5 })).toEqual({ signsFrom: 5 });
		expect(KeyRotated.safeParse({ signsFrom: 5, kid: "k" }).success).toBe(
			false,
		);
	});
});
