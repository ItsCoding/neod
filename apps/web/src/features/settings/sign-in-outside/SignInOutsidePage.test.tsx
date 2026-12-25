import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { guest, KIM_ID, ROBIN_ID } from "../guests/fixtures";
import { renderAt } from "../guests/test-utils";
import type { Outside } from "./queries";
import { SignInOutsidePage } from "./SignInOutsidePage";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	status: vi.fn(),
	check: vi.fn(),
	publish: vi.fn(),
	unpublish: vi.fn(),
	clientAdd: vi.fn(),
	clientAddCloudflare: vi.fn(),
	clientNewSecret: vi.fn(),
	clientGive: vi.fn(),
	clientTake: vi.fn(),
	clientRemove: vi.fn(),
	passkeyOptions: vi.fn(),
	passkeyAdd: vi.fn(),
	passkeyRemove: vi.fn(),
	passkeysConfirm: vi.fn(),
	startRegistration: vi.fn(),
}));
vi.mock("@simplewebauthn/browser", () => ({
	startRegistration: mocks.startRegistration,
	startAuthentication: vi.fn(),
	browserSupportsWebAuthn: () => true,
	WebAuthnAbortService: { cancelCeremony: vi.fn() },
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: async () => ({}) },
		},
		guests: { list: { query: mocks.list } },
		signInProvider: {
			status: { query: mocks.status },
			// nothing of neod's at Cloudflare: `CloudflareMethod.test.tsx` has that card
			cloudflareMethod: { query: async () => null },
			check: { mutate: mocks.check },
			publish: { mutate: mocks.publish },
			unpublish: { mutate: mocks.unpublish },
			clientAdd: { mutate: mocks.clientAdd },
			clientAddCloudflare: { mutate: mocks.clientAddCloudflare },
			clientNewSecret: { mutate: mocks.clientNewSecret },
			clientGive: { mutate: mocks.clientGive },
			clientTake: { mutate: mocks.clientTake },
			clientRemove: { mutate: mocks.clientRemove },
			ownerPasskeyOptions: { mutate: mocks.passkeyOptions },
			ownerPasskeyAdd: { mutate: mocks.passkeyAdd },
			ownerPasskeyRemove: { mutate: mocks.passkeyRemove },
			ownerPasskeysConfirm: { mutate: mocks.passkeysConfirm },
		},
	},
}));

const SECRET = "made-up-secret-7KQ4M2XD9fTaLw3P";
const HOST = "signin.example.com";

const cloudflare = {
	id: "cf",
	name: "Cloudflare Access",
	redirectUris: [
		"https://example-team.cloudflareaccess.com/cdn-cgi/access/callback",
	],
	people: [ROBIN_ID],
	createdAt: 1,
	cloudflare: true,
};
const photos = {
	id: "photos",
	name: "Photos",
	redirectUris: ["https://photos.example.com/auth/callback"],
	people: [],
	createdAt: 2,
	cloudflare: false,
};
const key = {
	id: "k1",
	name: "My phone",
	createdAt: Date.UTC(2026, 11, 25, 12),
	lastUsedAt: null,
	lastUsedNetwork: null,
	waiting: false,
};

const online = (over: Partial<Outside> = {}): Outside => ({
	name: HOST,
	base: "example.com",
	panel: window.location.origin,
	broken: null,
	issuer: `https://${HOST}`,
	authorizeUrl: `https://${HOST}/authorize`,
	tokenUrl: `https://${HOST}/token`,
	keysUrl: `https://${HOST}/jwks`,
	apps: [cloudflare, photos],
	passkeys: [key],
	enabled: true,
	ownerEmail: true,
	restoredAt: null,
	checked: null,
	...over,
});
const offline = (over: Partial<Outside> = {}) =>
	online({
		name: null,
		issuer: null,
		authorizeUrl: null,
		tokenUrl: null,
		keysUrl: null,
		apps: [],
		passkeys: [],
		...over,
	});

let stored: Outside;
const ok = { ok: true };
/** A critical call: refused until the password was given, once for each. */
const critical = (mock: ReturnType<typeof vi.fn>, answer: unknown = ok) => {
	let given = 0;
	mock.mockImplementation(async () => {
		if (mocks.confirm.mock.calls.length <= given) throw confirmRequiredError();
		given += 1;
		return answer;
	});
};

beforeEach(() => {
	stored = online();
	for (const m of Object.values(mocks)) m.mockReset().mockResolvedValue(ok);
	mocks.features.mockResolvedValue([
		"gateway",
		"app-login",
		"app-login.provider",
	]);
	mocks.list.mockResolvedValue([
		guest(),
		guest({
			id: KIM_ID,
			shortName: "kim",
			displayName: "Kim Example",
			email: "kim@example.com",
		}),
	]);
	mocks.status.mockImplementation(async () => stored);
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockResolvedValue({ enabled: false });
});

const show = () =>
	renderAt("/settings/sign-in-outside", () => <SignInOutsidePage />);
type User = ReturnType<typeof show>["user"];

const press = (user: User, name: string | RegExp, within_?: HTMLElement) =>
	user.click(
		(within_ ? within(within_) : screen).getByRole("button", { name }),
	);

/** The existing confirm step, with what it says it confirms. */
async function givePassword(user: User, line: string | RegExp) {
	const dialog = await screen.findByRole("dialog", {
		name: "Confirm it's you",
	});
	expect(within(dialog).getByText(line)).toBeTruthy();
	await user.type(within(dialog).getByLabelText("Password"), "pw");
	await press(user, "Confirm", dialog);
}

describe("Sign-in from outside", () => {
	it("is not there without its features", async () => {
		mocks.features.mockResolvedValue(["gateway", "app-login"]);
		const { history } = show();
		await waitFor(() => expect(history.location.pathname).toBe("/settings"));
		expect(mocks.status).not.toHaveBeenCalled();
	});

	it("puts the page online under a name, with the password", async () => {
		stored = offline();
		critical(mocks.publish, { name: HOST });
		const { user, container } = show();
		expect(await screen.findByText("Not on the Internet")).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
		await press(user, "Put it online");
		const dialog = await screen.findByRole("dialog", {
			name: "Put the sign-in page online",
		});
		expect(
			(within(dialog).getByLabelText("Name") as HTMLInputElement).value,
		).toBe("signin");
		expect(within(dialog).getByText(".example.com")).toBeTruthy();
		await press(user, "Continue", dialog);
		stored = online({ passkeys: [], apps: [] });
		await givePassword(
			user,
			"The sign-in page can be reached from the Internet at https://signin.example.com.",
		);
		expect(await screen.findByText("The sign-in page is online")).toBeTruthy();
		expect(mocks.publish).toHaveBeenLastCalledWith({ label: "signin" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("does not take a name that is none, and says what went wrong", async () => {
		stored = offline();
		mocks.publish.mockRejectedValue(
			trpcError(
				"A public name needs the Cloudflare tunnel: set it up in Settings first.",
				"UNAVAILABLE",
			),
		);
		const { user } = show();
		await user.click(
			await screen.findByRole("button", { name: "Put it online" }),
		);
		const dialog = await screen.findByRole("dialog");
		const name = within(dialog).getByLabelText("Name");
		await user.clear(name);
		await user.type(name, "Sign In");
		expect(
			within(dialog).getByText("Use lowercase letters, digits and dashes."),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Continue" }),
		).toHaveProperty("disabled", true);
		await user.clear(name);
		await user.type(name, "signin");
		await press(user, "Continue", dialog);
		expect(
			await within(dialog).findByText(/set it up in Settings first/),
		).toBeTruthy();
	});

	it("shows the address, the passkey, who asks and what an app is told", async () => {
		const { container } = show();
		// the address and the issuer
		expect(await screen.findAllByText(`https://${HOST}`)).toHaveLength(2);
		expect(screen.getByText("Online")).toBeTruthy();
		expect(screen.getByText("Through your Cloudflare tunnel.")).toBeTruthy();
		expect(screen.getByText("My phone")).toBeTruthy();
		expect(screen.getByText(/Added .* · never used/)).toBeTruthy();
		expect(await screen.findByText("You and Robin")).toBeTruthy();
		expect(screen.getByText("Only you")).toBeTruthy();
		for (const path of ["authorize", "token", "jwks"])
			expect(screen.getByText(`https://${HOST}/${path}`)).toBeTruthy();
		expect(
			screen.getByText(/stops new sign-ins at once\. Somebody who is already/),
		).toBeTruthy();
		// there is one for Cloudflare already
		expect(screen.queryByRole("button", { name: "Add Cloudflare" })).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("says that no passkey means no sign-in from outside", async () => {
		stored = online({ passkeys: [], apps: [] });
		show();
		expect(
			await screen.findByText("You can’t sign in from outside yet"),
		).toBeTruthy();
		expect(screen.getByText("No passkey yet.")).toBeTruthy();
		expect(screen.getByText(/Nothing uses it yet/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add Cloudflare" })).toBeTruthy();
	});

	it("shows a new app's secret once and keeps it nowhere", async () => {
		critical(mocks.clientAdd, { id: "new-app-id", secret: SECRET });
		const { user, client, history, baseElement } = show();
		await user.click(await screen.findByRole("button", { name: "Add app" }));
		const dialog = await screen.findByRole("dialog", { name: "Add app" });
		const go = within(dialog).getByRole("button", { name: "Continue" });
		expect(go).toHaveProperty("disabled", true);
		await user.type(within(dialog).getByLabelText("Name"), "Photos");
		const where = within(dialog).getByLabelText(
			"Where the app wants people back",
		);
		await user.type(where, "http://photos.example.com/cb");
		expect(within(dialog).getByText(/starts with https:\/\//)).toBeTruthy();
		await user.clear(where);
		await user.type(
			where,
			"https://photos.example.com/cb{Enter}https://photos.example.com/cb2",
		);
		await user.click(go);
		await givePassword(
			user,
			"Photos may ask neod who somebody is. Only you may use it for now.",
		);
		const made = await screen.findByRole("dialog", {
			name: "Copy this into Photos",
		});
		expect(mocks.clientAdd).toHaveBeenLastCalledWith({
			name: "Photos",
			redirectUris: [
				"https://photos.example.com/cb",
				"https://photos.example.com/cb2",
			],
		});
		expect(within(made).getByText(SECRET)).toBeTruthy();
		expect(within(made).getByText("new-app-id")).toBeTruthy();
		expect(
			within(made).getByRole("button", { name: "Copy the secret" }),
		).toBeTruthy();
		expect((await axe(baseElement)).violations).toEqual([]);
		await press(user, "Done", made);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(baseElement.innerHTML).not.toContain(SECRET);
		const kept = JSON.stringify([
			client
				.getQueryCache()
				.getAll()
				.map((q) => q.state.data),
			client
				.getMutationCache()
				.getAll()
				.map((m) => m.state),
			history.location.href,
			document.title,
		]);
		expect(kept).not.toContain(SECRET);
	});

	it("adds Cloudflare by its team name", async () => {
		stored = online({ apps: [] });
		critical(mocks.clientAddCloudflare, { id: "cf-id", secret: SECRET });
		const { user } = show();
		await user.click(
			await screen.findByRole("button", { name: "Add Cloudflare" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Add Cloudflare",
		});
		await user.type(within(dialog).getByLabelText("Team name"), "example-team");
		await press(user, "Continue", dialog);
		await givePassword(user, "Cloudflare Access may ask neod who somebody is.");
		const made = await screen.findByRole("dialog", {
			name: "Copy this into Cloudflare Access",
		});
		// what Cloudflare's form needs beyond the values: without PKCE neod refuses the sign-in
		expect(
			within(made).getByText(
				/switch PKCE on.*groups under OIDC Claims, not OIDC Scopes, one field per claim/,
			),
		).toBeTruthy();
		expect(mocks.clientAddCloudflare).toHaveBeenLastCalledWith({
			team: "example-team",
		});
	});

	it("makes a new secret after the password alone", async () => {
		critical(mocks.clientNewSecret, { secret: SECRET });
		const { user } = show();
		await screen.findByText("Cloudflare Access");
		await user.click(
			screen.getAllByRole("button", { name: /New secret/ })[0] as Element,
		);
		await givePassword(
			user,
			"neod makes a new secret. The old one stops working at once, so the app needs the new one.",
		);
		const made = await screen.findByRole("dialog", {
			name: "Copy this into Cloudflare Access",
		});
		expect(within(made).getByText(SECRET)).toBeTruthy();
		expect(mocks.clientNewSecret).toHaveBeenLastCalledWith({ id: "cf" });
	});

	it("gives an app to a guest with the password and takes it away without", async () => {
		critical(mocks.clientGive);
		const { user } = show();
		await screen.findByText("You and Robin");
		await press(user, "Who may use it: Cloudflare Access");
		let dialog = await screen.findByRole("dialog", {
			name: "Who may use Cloudflare Access",
		});
		expect(
			within(dialog).getByText(
				/also needs a policy at Cloudflare.*Write none that lets in anybody/,
			),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("checkbox", { name: /Kim Example/ }),
		);
		await press(user, "Save", dialog);
		await givePassword(user, "Kim Example may use it as well.");
		expect(await screen.findByText("Saved")).toBeTruthy();
		expect(mocks.clientGive).toHaveBeenLastCalledWith({
			id: "cf",
			persons: [KIM_ID],
		});
		expect(mocks.clientTake).not.toHaveBeenCalled();

		mocks.clientGive.mockClear();
		await press(user, "Who may use it: Cloudflare Access");
		dialog = await screen.findByRole("dialog", {
			name: "Who may use Cloudflare Access",
		});
		await user.click(
			within(dialog).getByRole("checkbox", { name: /Robin Example/ }),
		);
		await press(user, "Save", dialog);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.clientTake).toHaveBeenCalledWith({
			id: "cf",
			person: ROBIN_ID,
		});
		expect(mocks.clientGive).not.toHaveBeenCalled();
	});

	it("removes an app and a passkey without the password", async () => {
		const { user } = show();
		await user.click(
			await screen.findByRole("button", { name: "Remove Photos" }),
		);
		expect(await screen.findByText("Removed")).toBeTruthy();
		expect(mocks.clientRemove).toHaveBeenCalledWith({ id: "photos" });
		await press(user, "Remove My phone");
		expect(await screen.findByText("Passkey removed")).toBeTruthy();
		expect(mocks.passkeyRemove).toHaveBeenCalledWith({ id: "k1" });
		expect(mocks.confirm).not.toHaveBeenCalled();
	});

	it("takes the page down after saying what that ends", async () => {
		const { user } = show();
		await user.click(await screen.findByRole("button", { name: "Take down" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Take the sign-in page down?",
		});
		expect(
			within(dialog).getByText(/nobody can sign in to them with neod/),
		).toBeTruthy();
		stored = offline();
		await press(user, "Take down", dialog);
		expect(await screen.findByText("The sign-in page is down")).toBeTruthy();
		expect(mocks.unpublish).toHaveBeenCalled();
		expect(await screen.findByText("Not on the Internet")).toBeTruthy();
	});

	it("lists the passkeys that wait after a restore and confirms them with the password", async () => {
		stored = online({ restoredAt: 5, passkeys: [{ ...key, waiting: true }] });
		critical(mocks.passkeysConfirm);
		const { user } = show();
		expect(await screen.findByText(/neod was restored/)).toBeTruthy();
		expect(screen.getByText("Waiting")).toBeTruthy();
		await press(user, "Confirm them");
		stored = online();
		await givePassword(
			user,
			"Your passkeys for outside can sign you in again: My phone.",
		);
		await waitFor(() =>
			expect(screen.queryByText(/neod was restored/)).toBeNull(),
		);
	});

	it("checks the name and says what is wrong and what to do", async () => {
		const problem = `https://${HOST}/jwks: no answer`;
		const checked = { at: Date.now(), ok: false, problem };
		mocks.check.mockImplementation(async () => {
			stored = online({ checked });
			return checked;
		});
		const { user } = show();
		await user.click(await screen.findByRole("button", { name: "Check" }));
		expect(await screen.findByText("Not answering")).toBeTruthy();
		expect(
			screen.getByText(/Look at the tunnel in Settings, Cloudflare/),
		).toBeTruthy();
		expect(screen.queryByText("Online")).toBeNull();
	});

	it("says when a name is there and does not work, and offers to take it down", async () => {
		stored = offline({ broken: HOST });
		show();
		expect(await screen.findByText("Not working")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Take down" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Put it online" })).toBeNull();
	});

	it("sends an owner without names to them", async () => {
		stored = offline({ enabled: false, base: null });
		show();
		expect(await screen.findByText("Set up names first")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Put it online" })).toBeNull();
	});

	it("adds a passkey for outside: the password, then the browser", async () => {
		stored = online({ passkeys: [] });
		critical(mocks.passkeyOptions, { challenge: "c1" });
		mocks.startRegistration.mockResolvedValue({ id: "cred" });
		const { user } = show();
		await user.click(
			(
				await screen.findAllByRole("button", { name: "Add passkey" })
			)[0] as Element,
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Add a passkey for outside",
		});
		expect(
			(within(dialog).getByLabelText("Name") as HTMLInputElement).value,
		).toBe("My phone");
		await press(user, "Continue", dialog);
		await givePassword(
			user,
			"This passkey signs you in on the public sign-in page.",
		);
		expect(await screen.findByText("Passkey added")).toBeTruthy();
		expect(mocks.startRegistration).toHaveBeenCalledWith({
			optionsJSON: { challenge: "c1" },
		});
		expect(mocks.passkeyAdd).toHaveBeenCalledWith({
			name: "My phone",
			response: { id: "cred" },
		});
	});

	it("says where a passkey for outside can be added from", async () => {
		stored = online({ passkeys: [], panel: "https://neo.example.com" });
		const { user } = show();
		await user.click(
			(
				await screen.findAllByRole("button", { name: "Add passkey" })
			)[0] as Element,
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByRole("link", { name: "https://neo.example.com" }),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: "Continue" }),
		).toHaveProperty("disabled", true);
	});
});
