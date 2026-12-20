import { describe, expect, it } from "vitest";
import { app } from "../fixtures";
import {
	addAddress,
	confirmedEmptyOf,
	initialState,
	needsDesktopWord,
	removeAddress,
	suggestName,
	toInstallInput,
} from "./state";

const LOCAL = {
	id: "local",
	label: "This server (local disk)",
	path: "/srv/data",
	freeBytes: 1,
};
const OP = "11111111-1111-4111-8111-111111111111";
const home = {
	type: "home" as const,
	label: "gallery",
	service: "gallery",
	port: 3000,
	reach: "both" as const,
	signIn: false,
};

describe("the wizard's state", () => {
	it("suggests the app's name, then numbers it", () => {
		expect(suggestName("gallery", [])).toBe("gallery");
		expect(suggestName("gallery", ["gallery"])).toBe("gallery-2");
		expect(suggestName("gallery", ["gallery", "gallery-2"])).toBe("gallery-3");
		// what is no stack name becomes one
		expect(suggestName("Uptime_Kuma", [])).toBe("uptime-kuma");
		// a name neo keeps for itself is numbered too
		expect(suggestName("images", [])).toBe("images-2");
	});

	it("starts with the template's defaults and no address", () => {
		const state = initialState(app(), ["gallery"]);
		expect(state).toMatchObject({
			name: "gallery-2",
			values: { TITLE: "My gallery" },
			confirmedEmpty: [],
			addresses: [],
			primary: null,
			backup: true,
			acknowledged: [],
			desktopAcknowledged: false,
		});
	});

	it("makes the input of the server: ids and values only", () => {
		let state = initialState(app(), []);
		state = {
			...state,
			values: { ADMIN_EMAIL: "a@example.org", TITLE: "" },
			acknowledged: ["docker_socket"],
		};
		state = addAddress(state, home);
		state = addAddress(state, {
			type: "public",
			label: "photos",
			zone: "example.org",
			service: "gallery",
			port: 3000,
			access: "email",
			emails: "a@example.org, b@example.org",
		});
		state = addAddress(state, {
			type: "custom",
			domain: "Pics.Family.dev",
			service: "gallery",
			port: 3000,
			access: "anyone",
			emails: "left over",
		});
		state = addAddress(state, {
			type: "port",
			hostPort: 3300,
			service: "gallery",
			port: 3000,
		});
		expect(
			toInstallInput(state, OP, { app: app(), locations: [LOCAL] }),
		).toEqual({
			opId: OP,
			key: "coolify.gallery",
			name: "gallery",
			values: { ADMIN_EMAIL: "a@example.org" },
			folders: [
				{
					id: "gallery:/usr/src/photos",
					path: "/srv/data/gallery/gallery-photos",
				},
				// the app's own data stays in its volume
				{ id: "db:/var/lib/postgresql/data", path: null },
			],
			addresses: [
				{
					type: "home",
					label: "gallery",
					service: "gallery",
					port: 3000,
					reach: "both",
					signIn: false,
				},
				{
					type: "public",
					domain: "photos.example.org",
					service: "gallery",
					port: 3000,
					access: "email",
					emails: ["a@example.org", "b@example.org"],
				},
				{
					type: "public",
					domain: "pics.family.dev",
					service: "gallery",
					port: 3000,
					access: "anyone",
					emails: [],
				},
				{ type: "direct", hostPort: 3300, service: "gallery", port: 3000 },
			],
			primary: 0,
			acknowledge: ["docker_socket"],
			backup: true,
		});
	});

	it("moves the app's own address to the first left when it is removed", () => {
		let state = initialState(app(), []);
		for (const label of ["a", "b", "c"])
			state = addAddress(state, { ...home, label });
		expect(state.primary).toBe(0);
		state = { ...state, primary: 2 };
		expect(removeAddress(state, 0).primary).toBe(1);
		expect(removeAddress(state, 2).primary).toBe(0);
		state = removeAddress(removeAddress(removeAddress(state, 0), 0), 0);
		expect(state.primary).toBeNull();
	});
});

describe("the settings left empty on purpose", () => {
	const asked = {
		key: "NOTE",
		label: "Note",
		type: "text" as const,
		required: false,
		default: null,
		generator: null,
		emptyNeedsConfirm: true,
	};
	const withNote = () => app({ fields: [...app().fields, asked] });
	const ticked = (values: Record<string, string> = {}) => ({
		...initialState(withNote(), []),
		values,
		confirmedEmpty: ["NOTE", "GONE"],
	});

	it("are sent when the field is asked about and still empty", () => {
		expect(confirmedEmptyOf(ticked(), withNote())).toEqual(["NOTE"]);
		expect(
			toInstallInput(ticked(), OP, { app: withNote(), locations: [LOCAL] })
				.confirmedEmpty,
		).toEqual(["NOTE"]);
	});

	it("are not sent once the owner typed a value, nor for a field that is no such field", () => {
		expect(confirmedEmptyOf(ticked({ NOTE: "x" }), withNote())).toEqual([]);
		expect(
			toInstallInput(ticked({ NOTE: "x" }), OP, {
				app: withNote(),
				locations: [LOCAL],
			}),
		).not.toHaveProperty("confirmedEmpty");
	});
});

describe("a desktop with no login of its own", () => {
	const desktop = () => app({ desktop: true });
	const withAddress = (address: Parameters<typeof addAddress>[1]) =>
		addAddress(initialState(desktop(), []), address);
	const send = (state: ReturnType<typeof initialState>, over = desktop()) =>
		toInstallInput(state, OP, { app: over, locations: [LOCAL] });

	it("needs the owner's word for an address without sign-in, a port, or a public one for anyone", () => {
		const open = [
			{ ...home, signIn: false },
			{ type: "port" as const, hostPort: 3300, service: "gallery", port: 3000 },
			{
				type: "public" as const,
				label: "d",
				zone: "example.org",
				service: "gallery",
				port: 3000,
				access: "anyone" as const,
				emails: "",
			},
			{
				type: "custom" as const,
				domain: "d.family.dev",
				service: "gallery",
				port: 3000,
				access: "anyone" as const,
				emails: "",
			},
		];
		for (const address of open)
			expect(needsDesktopWord(withAddress(address), desktop())).toBe(true);
	});

	it("needs none with sign-in, with an email login, with no address, or for an app that is no desktop", () => {
		expect(
			needsDesktopWord(withAddress({ ...home, signIn: true }), desktop()),
		).toBe(false);
		expect(
			needsDesktopWord(
				withAddress({
					type: "public",
					label: "d",
					zone: "example.org",
					service: "gallery",
					port: 3000,
					access: "email",
					emails: "a@example.org",
				}),
				desktop(),
			),
		).toBe(false);
		expect(needsDesktopWord(initialState(desktop(), []), desktop())).toBe(
			false,
		);
		expect(
			needsDesktopWord(withAddress({ ...home, signIn: false }), app()),
		).toBe(false);
	});

	it("sends the acknowledgement for a desktop only when it was ticked", () => {
		const open = { ...withAddress({ ...home, signIn: false }) };
		expect(send(open)).not.toHaveProperty("desktopAcknowledged");
		expect(send({ ...open, desktopAcknowledged: true })).toHaveProperty(
			"desktopAcknowledged",
			true,
		);
		expect(
			send({ ...open, desktopAcknowledged: true }, app()),
		).not.toHaveProperty("desktopAcknowledged");
	});
});
