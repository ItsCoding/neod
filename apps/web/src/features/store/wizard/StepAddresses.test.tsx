import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { type Api, makeApi, renderStore } from "../test-utils";
import { next, setupWizard, walk } from "./test-setup";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	mockViewport(true);
	// tests below add them: they would stay for the next one
	delete (api as { features?: unknown }).features;
	delete (api as { network?: unknown }).network;
	Object.assign(api, makeApi());
	setupWizard(api);
});

async function open() {
	renderStore("/store/install/coolify.gallery");
	await walk(2);
	await screen.findByRole("heading", { name: "How to reach it" });
}
const add = () =>
	userEvent.click(screen.getByRole("button", { name: "Add address" }));
const card = (n: number) =>
	within(screen.getByRole("group", { name: `Address ${n}` }));
const type = (n: number, name: string) =>
	userEvent.click(card(n).getByRole("button", { name }));

describe("the install wizard: addresses", () => {
	it("starts empty, adds and removes", async () => {
		await open();
		expect(screen.queryByRole("group", { name: "Address 1" })).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
		await add();
		expect(screen.getByLabelText("Name of address 1")).toHaveProperty(
			"value",
			"gallery",
		);
		await add();
		expect(screen.getByLabelText("Name of address 2")).toHaveProperty(
			"value",
			"gallery-2",
		);
		await userEvent.click(card(1).getByRole("button", { name: "Remove" }));
		expect(screen.getByLabelText("Name of address 1")).toHaveProperty(
			"value",
			"gallery-2",
		);
		expect(screen.queryByRole("group", { name: "Address 2" })).toBeNull();
	});

	it("allows one direct port only", async () => {
		await open();
		await add();
		await add();
		await type(1, "Port");
		expect(card(2).getByRole("button", { name: "Port" })).toHaveProperty(
			"disabled",
			true,
		);
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.type(
			screen.getByLabelText("Port on the server of address 1"),
			"3300",
		);
		expect(next()).toHaveProperty("disabled", false);
	});

	it("accepts a custom domain of the account and blocks any other", async () => {
		await open();
		await add();
		await type(1, "Custom domain");
		await userEvent.type(
			screen.getByLabelText("Email addresses of address 1"),
			"a@example.org",
		);
		const domain = screen.getByLabelText("Full domain of address 1");
		await userEvent.type(domain, "a.example.org");
		expect(screen.getByText(/neod creates the DNS record/)).toBeTruthy();
		expect(next()).toHaveProperty("disabled", false);
		await userEvent.clear(domain);
		await userEvent.type(domain, "x.other.net");
		expect(screen.getByText(/Not in your Cloudflare account/)).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
	});

	it("warns before a database and before a public name anyone may open", async () => {
		await open();
		await add();
		expect(screen.queryByText(/publish a database/)).toBeNull();
		await userEvent.selectOptions(
			screen.getByLabelText("Container of address 1"),
			"db",
		);
		expect(screen.getByText(/publish a database/)).toBeTruthy();
		await type(1, "Public");
		await userEvent.click(card(1).getByRole("button", { name: "Anyone" }));
		expect(
			screen.getByText(/first visitor often becomes the admin/),
		).toBeTruthy();
	});

	it("takes another port by number", async () => {
		await open();
		await add();
		await userEvent.selectOptions(
			screen.getByLabelText("Port of address 1"),
			"other",
		);
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.type(
			screen.getByLabelText("Other port of address 1"),
			"8080",
		);
		expect(next()).toHaveProperty("disabled", false);
	});

	it("chooses the app's own address among those added", async () => {
		await open();
		await add();
		await add();
		const own = screen.getByLabelText("The app's own address");
		expect(own).toHaveProperty("value", "0");
		await userEvent.selectOptions(own, "1");
		await userEvent.click(card(2).getByRole("button", { name: "Remove" }));
		expect(screen.getByLabelText("The app's own address")).toHaveProperty(
			"value",
			"0",
		);
	});

	it("offers only what this server can serve, and says why", async () => {
		api.catalog.context.query.mockResolvedValue({
			homeSuffix: null,
			zones: [],
			serverAddress: "192.168.1.50",
			locations: [
				{ id: "local", label: "Local", path: "/srv/data", freeBytes: null },
			],
		});
		await open();
		expect(screen.getByText(/Home addresses need neod's gateway/)).toBeTruthy();
		expect(screen.getByText(/Public addresses need Cloudflare/)).toBeTruthy();
		await add();
		expect(card(1).queryByRole("button", { name: "Home" })).toBeNull();
		expect(card(1).queryByRole("button", { name: "Public" })).toBeNull();
		expect(card(1).getByRole("button", { name: "Port" })).toBeTruthy();
	});
});

describe("the install wizard: a desktop with no login of its own", () => {
	const WORD =
		"This desktop has no login of its own. Anyone who can open this address controls it.";
	const word = () => screen.queryByRole("checkbox", { name: WORD });
	const signIn = () =>
		screen.getByRole("switch", {
			name: "Ask for neod sign-in first, address 1",
		});

	beforeEach(() => {
		setupWizard(api, { desktop: true });
	});

	it("starts a home address with the neod sign-in on, and asks for nothing", async () => {
		await open();
		await add();
		expect(signIn()).toHaveProperty("checked", true);
		expect(word()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
	});

	it("asks for the owner's word when the sign-in goes off, and waits for it", async () => {
		await open();
		await add();
		await userEvent.click(signIn());
		expect(word()).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.click(word() as HTMLElement);
		expect(next()).toHaveProperty("disabled", false);
		// the sign-in on again: nothing to confirm
		await userEvent.click(signIn());
		expect(word()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
	});

	it("asks for it for a direct port and for a public address for anyone", async () => {
		await open();
		await add();
		await type(1, "Port");
		await userEvent.type(
			screen.getByLabelText("Port on the server of address 1"),
			"3300",
		);
		expect(word()).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
		await type(1, "Public");
		// the sign-in a home address has does not come along: email login is the default
		expect(word()).toBeNull();
		await userEvent.type(
			screen.getByLabelText("Email addresses of address 1"),
			"a@example.org",
		);
		expect(next()).toHaveProperty("disabled", false);
		await userEvent.click(card(1).getByRole("button", { name: "Anyone" }));
		expect(word()).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.click(word() as HTMLElement);
		expect(next()).toHaveProperty("disabled", false);
	});

	it("a home address made by changing the type has the sign-in on too", async () => {
		await open();
		await add();
		await type(1, "Port");
		await type(1, "Home");
		expect(signIn()).toHaveProperty("checked", true);
	});

	it("an app that is no desktop adds a home address without sign-in and asks for nothing", async () => {
		setupWizard(api);
		await open();
		await add();
		expect(signIn()).toHaveProperty("checked", false);
		expect(word()).toBeNull();
	});
});

describe("the install wizard: sign-in with neod and a way around it", () => {
	const signIn = (n: number) =>
		screen.getByRole("switch", {
			name: `Ask for neod sign-in first, address ${n}`,
		});
	const refusal = () => screen.queryByText(/cannot be installed together/);

	const withAppLogin = (certificate = "valid") => {
		setupWizard(api);
		Object.assign(api, {
			network: {
				gateway: {
					status: {
						query: vi.fn().mockResolvedValue({
							certificate: { state: certificate },
						}),
					},
				},
			},
			features: {
				list: {
					query: vi.fn().mockResolvedValue(["store", "gateway", "app-login"]),
				},
			},
		});
	};

	/** A home address that asks for the sign-in, and a second card. */
	async function two() {
		await open();
		await add();
		await userEvent.click(signIn(1));
		await add();
	}

	it("says before sending that a direct port goes around the sign-in, and lets either go", async () => {
		withAppLogin();
		await two();
		await type(2, "Port");
		await userEvent.type(
			screen.getByLabelText("Port on the server of address 2"),
			"3300",
		);
		expect(await screen.findByText(/a direct port cannot/)).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.click(signIn(1));
		expect(refusal()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
		await userEvent.click(signIn(1));
		await userEvent.click(card(2).getByRole("button", { name: "Remove" }));
		expect(refusal()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
	});

	it("says so for a home address without it and for a public address for anyone", async () => {
		withAppLogin();
		await two();
		// the second home address has the sign-in off
		expect(await screen.findByText(/a home address without it/)).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
		await type(2, "Public");
		await userEvent.type(
			screen.getByLabelText("Email addresses of address 2"),
			"a@example.org",
		);
		expect(refusal()).toBeNull();
		await userEvent.click(card(2).getByRole("button", { name: "Anyone" }));
		expect(screen.getByText(/a public address anyone can open/)).toBeTruthy();
		expect(next()).toHaveProperty("disabled", true);
	});

	it("says nothing while the gateway has no certificate", async () => {
		withAppLogin("missing");
		await two();
		await type(2, "Port");
		await userEvent.type(
			screen.getByLabelText("Port on the server of address 2"),
			"3300",
		);
		expect(refusal()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
	});

	it("says nothing without app-login", async () => {
		setupWizard(api);
		await two();
		await type(2, "Port");
		await userEvent.type(
			screen.getByLabelText("Port on the server of address 2"),
			"3300",
		);
		expect(refusal()).toBeNull();
		expect(next()).toHaveProperty("disabled", false);
	});
});
