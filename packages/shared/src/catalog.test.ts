import { describe, expect, test } from "vitest";
import {
	type AddressInput,
	CatalogApp,
	CatalogField,
	CatalogKey,
	catalogFieldError,
	compareSetups,
	exposesDesktop,
	InstallInput,
} from "./catalog.js";

test("setups are ordered Standard, PostgreSQL, MariaDB, MySQL, then by name", () => {
	expect(
		["MySQL", "Runner", "Standard", "MariaDB", "PostgreSQL", "Auth"].sort(
			compareSetups,
		),
	).toEqual(["Standard", "PostgreSQL", "MariaDB", "MySQL", "Auth", "Runner"]);
});

const base = {
	opId: "8c5b0d0e-1f7a-4f5e-9d0b-2a2c9f4d8a11",
	key: "coolify.uptime-kuma",
	name: "uptime-kuma",
	values: {},
	folders: [],
	addresses: [],
	primary: null,
	acknowledge: [],
	backup: true,
};
const direct = {
	type: "direct",
	hostPort: 8080,
	service: "web",
	port: 80,
} as const;
const publicName = {
	type: "public",
	domain: "photos.example.org",
	service: "web",
	port: 80,
	access: "email",
	emails: ["owner@example.org"],
} as const;

const ok = (input: unknown) => InstallInput.safeParse(input).success;

describe("InstallInput", () => {
	test("accepts no address and no primary", () => {
		expect(ok(base)).toBe(true);
	});

	test("accepts one address of each type", () => {
		expect(
			ok({
				...base,
				primary: 0,
				addresses: [
					{
						type: "home",
						label: "kuma",
						service: "web",
						port: 80,
						reach: "both",
						signIn: false,
					},
					publicName,
					direct,
				],
			}),
		).toBe(true);
	});

	test("refuses two direct ports", () => {
		expect(
			ok({ ...base, addresses: [direct, { ...direct, hostPort: 8081 }] }),
		).toBe(false);
	});

	test.each([0, 65536])("refuses port %i", (port) => {
		expect(ok({ ...base, addresses: [{ ...direct, hostPort: port }] })).toBe(
			false,
		);
		expect(ok({ ...base, addresses: [{ ...direct, port }] })).toBe(false);
	});

	test("refuses a relative folder path", () => {
		expect(ok({ ...base, folders: [{ id: "a", path: "data/x" }] })).toBe(false);
		expect(ok({ ...base, folders: [{ id: "a", path: "/srv/../x" }] })).toBe(
			false,
		);
		expect(ok({ ...base, folders: [{ id: "a", path: null }] })).toBe(true);
	});

	test("refuses a primary outside the addresses", () => {
		expect(ok({ ...base, addresses: [direct], primary: 1 })).toBe(false);
		expect(ok({ ...base, primary: 0 })).toBe(false);
		expect(ok({ ...base, addresses: [direct], primary: -1 })).toBe(false);
	});

	test("refuses email access without emails", () => {
		expect(ok({ ...base, addresses: [{ ...publicName, emails: [] }] })).toBe(
			false,
		);
		expect(
			ok({
				...base,
				addresses: [{ ...publicName, access: "anyone", emails: [] }],
			}),
		).toBe(true);
	});

	test.each(["images", "new", "volumes"])(
		"refuses the Docker page name %s",
		(name) => {
			expect(ok({ ...base, name })).toBe(false);
		},
	);

	test("refuses a reserved home label", () => {
		expect(
			ok({
				...base,
				addresses: [
					{
						type: "home",
						label: "neo",
						service: "web",
						port: 80,
						reach: "lan",
						signIn: false,
					},
				],
			}),
		).toBe(false);
	});
});

describe("CatalogKey", () => {
	test("is source dot app id", () => {
		expect(CatalogKey.safeParse("coolify.n8n-with-postgres").success).toBe(
			true,
		);
		expect(CatalogKey.safeParse("coolify.../x").success).toBe(false);
		expect(CatalogKey.safeParse("uptime-kuma").success).toBe(false);
	});
});

describe("catalogFieldError and an empty value that needs confirming", () => {
	const field: CatalogField = {
		key: "FOO",
		label: "Foo",
		type: "text",
		required: false,
		default: null,
		generator: null,
		emptyNeedsConfirm: true,
	};

	test("an empty value that nobody confirmed is an error", () => {
		expect(catalogFieldError(field, "")).toMatch(/Foo is empty/);
		expect(catalogFieldError(field, "", ["BAR"])).toMatch(/Foo is empty/);
	});

	test("an empty value the owner confirmed is fine", () => {
		expect(catalogFieldError(field, "", ["FOO"])).toBeNull();
	});

	test("a value is fine, confirmed or not", () => {
		expect(catalogFieldError(field, "x")).toBeNull();
		expect(catalogFieldError(field, "x", ["FOO"])).toBeNull();
	});

	test("a required field needs a value even when its key is confirmed", () => {
		expect(catalogFieldError({ ...field, required: true }, "", ["FOO"])).toBe(
			"Foo is needed",
		);
	});

	test("a field without the flag may be empty", () => {
		const { emptyNeedsConfirm: _, ...plain } = field;
		expect(catalogFieldError(plain, "")).toBeNull();
	});

	test("a stored manifest field without the flag still parses", () => {
		const { emptyNeedsConfirm: _, ...plain } = field;
		expect(CatalogField.safeParse(plain).success).toBe(true);
	});

	test("the install input takes the confirmed keys, and none that is no name", () => {
		expect(ok({ ...base, confirmedEmpty: ["FOO"] })).toBe(true);
		expect(ok(base)).toBe(true);
		expect(ok({ ...base, confirmedEmpty: ["not a name"] })).toBe(false);
	});
});

describe("a desktop app", () => {
	const home = (signIn: boolean): AddressInput =>
		({
			type: "home",
			label: "kuma",
			service: "web",
			port: 3000,
			reach: "both",
			signIn,
		}) as const;
	const protectedName: AddressInput = {
		...publicName,
		emails: [...publicName.emails],
	};
	const anyone: AddressInput = {
		...protectedName,
		access: "anyone",
		emails: [],
	};
	const port: AddressInput = { ...direct };

	test("a home address with sign-in is not exposed", () => {
		expect(exposesDesktop([home(true)])).toBe(false);
		expect(exposesDesktop([protectedName])).toBe(false);
		expect(exposesDesktop([])).toBe(false);
	});

	test("no sign-in, a direct port or a public address for anyone is exposed", () => {
		expect(exposesDesktop([home(false)])).toBe(true);
		expect(exposesDesktop([port])).toBe(true);
		expect(exposesDesktop([anyone])).toBe(true);
		expect(exposesDesktop([home(true), port])).toBe(true);
	});

	test("the install input may carry the acknowledgement, and need not", () => {
		expect(ok({ ...base, desktopAcknowledged: true })).toBe(true);
		expect(ok({ ...base, desktopAcknowledged: "yes" })).toBe(false);
	});

	test("a stored manifest without the field still parses, and the field is only ever true", () => {
		const stored = {
			key: "linuxserver.firefox",
			source: "linuxserver",
			appId: "firefox",
			sourceHash: "x",
			converterVersion: 7,
			name: "Firefox",
			summary: "",
			category: "",
			tags: [],
			icon: null,
			compose: "services: {}",
			services: [],
			web: null,
			fields: [],
			folders: [],
			level: "basic",
			manualReason: null,
			extraPermissions: false,
			unmaintained: false,
		};
		expect(CatalogApp.parse(stored).desktop).toBeUndefined();
		expect(CatalogApp.parse({ ...stored, desktop: true }).desktop).toBe(true);
		expect(CatalogApp.safeParse({ ...stored, desktop: false }).success).toBe(
			false,
		);
	});
});
