import type { GuestView } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import {
	APPS,
	guest,
	invited,
	KIM_ID,
	PHOTOS,
	ROBIN_ID,
	SPOTIFY,
} from "./fixtures";
import { GuestPage } from "./GuestPage";
import { GuestsPage } from "./GuestsPage";
import { renderAt } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	apps: vi.fn(),
	signIn: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	link: vi.fn(),
	give: vi.fn(),
	take: vi.fn(),
	switchOn: vi.fn(),
	switchOff: vi.fn(),
	remove: vi.fn(),
	signOutEverywhere: vi.fn(),
	signOutApp: vi.fn(),
	removePasskey: vi.fn(),
	outside: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		network: { gateway: { route: { list: { query: mocks.signIn } } } },
		signInProvider: { status: { query: mocks.outside } },
		guests: {
			list: { query: mocks.list },
			apps: { query: mocks.apps },
			link: { mutate: mocks.link },
			give: { mutate: mocks.give },
			take: { mutate: mocks.take },
			switchOn: { mutate: mocks.switchOn },
			switchOff: { mutate: mocks.switchOff },
			remove: { mutate: mocks.remove },
			signOutEverywhere: { mutate: mocks.signOutEverywhere },
			signOutApp: { mutate: mocks.signOutApp },
			removePasskey: { mutate: mocks.removePasskey },
		},
	},
}));

let stored: GuestView[];
const ok = { ok: true };

beforeEach(() => {
	stored = [guest(), invited()];
	for (const m of Object.values(mocks)) m.mockReset().mockResolvedValue(ok);
	mocks.features.mockResolvedValue(["app-login", "gateway"]);
	mocks.list.mockImplementation(async () => stored);
	mocks.apps.mockResolvedValue(APPS);
	mocks.signIn.mockResolvedValue({ keysUrl: null, addresses: [] });
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.link.mockResolvedValue({
		id: KIM_ID,
		url: "https://login.lab.example.com/invite#abc",
		expiresAt: 1,
	});
});

const show = (id = ROBIN_ID) =>
	renderAt(`/settings/guests/${id}`, (path) =>
		path === "/settings/guests" ? <GuestsPage /> : <GuestPage id={id} />,
	);

const click = async (
	user: ReturnType<typeof show>["user"],
	name: string,
	within_?: HTMLElement,
) =>
	user.click(
		within_
			? within(within_).getByRole("button", { name })
			: await screen.findByRole("button", { name }),
	);

describe("GuestPage", () => {
	it("says until when the link of an invited guest works and offers a new one", async () => {
		const { user } = show(KIM_ID);
		expect(await screen.findByText(/The link works once, until/)).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "New link" })[0] as Element,
		);
		expect(
			await screen.findByRole("dialog", { name: "Link for Kim" }),
		).toBeTruthy();
		expect(mocks.link).toHaveBeenCalledWith({ id: KIM_ID });
		expect(screen.getByText("No passkey yet.")).toBeTruthy();
	});

	it("switches off after one question and no password", async () => {
		const { user } = show();
		await click(user, "Switch off");
		const ask = await screen.findByRole("dialog", {
			name: "Switch off Robin Example?",
		});
		expect(ask.textContent).not.toMatch(/public/);
		await click(user, "Switch off", ask);
		await waitFor(() =>
			expect(mocks.switchOff).toHaveBeenCalledWith({ id: ROBIN_ID }),
		);
		expect(
			await screen.findByText("Robin Example is switched off"),
		).toBeTruthy();
		expect(mocks.confirm).not.toHaveBeenCalled();
	});

	it("offers to switch a guest on again, with the password", async () => {
		stored = [guest({ state: "off", sessions: [] })];
		mocks.switchOn.mockImplementation(async () => {
			if (mocks.confirm.mock.calls.length === 0) throw confirmRequiredError();
			return ok;
		});
		const { user } = show();
		expect(await screen.findByText("Switched off")).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "Switch on" })[0] as Element,
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.type(within(confirm).getByLabelText("Password"), "pw");
		await click(user, "Confirm", confirm);
		await waitFor(() => expect(mocks.switchOn).toHaveBeenCalledTimes(2));
		expect(screen.queryByRole("button", { name: "New link" })).toBeNull();
	});

	it("removing goes back to the list with the undo hint", async () => {
		const { user, history } = show();
		await click(user, "Remove");
		const ask = await screen.findByRole("dialog", {
			name: "Remove Robin Example?",
		});
		await click(user, "Remove guest", ask);
		await waitFor(() =>
			expect(history.location.pathname).toBe("/settings/guests"),
		);
		expect(mocks.remove).toHaveBeenCalledWith({ id: ROBIN_ID });
		expect(
			await screen.findByText("You can undo this under Removed."),
		).toBeTruthy();
	});

	it("says that removing the only passkey needs a new link", async () => {
		const { user } = show();
		await click(user, "Remove Robin’s phone");
		const ask = await screen.findByRole("dialog", {
			name: "Remove “Robin’s phone”?",
		});
		expect(ask.textContent).toContain(
			"It is their only passkey: they will need a new link.",
		);
		await click(user, "Remove passkey", ask);
		await waitFor(() =>
			expect(mocks.removePasskey).toHaveBeenCalledWith({
				id: ROBIN_ID,
				passkey: "p1",
			}),
		);
	});

	it("takes an app away, adds one and signs out of one, by their ids", async () => {
		stored = [guest({ apps: [SPOTIFY] })];
		const { user } = show();
		await click(user, "Take away spotify");
		await waitFor(() =>
			expect(mocks.take).toHaveBeenCalledWith({ id: ROBIN_ID, app: SPOTIFY }),
		);
		await click(user, "Sign out of spotify");
		await waitFor(() =>
			expect(mocks.signOutApp).toHaveBeenCalledWith({
				id: ROBIN_ID,
				grant: "g1",
			}),
		);
		await click(user, "Add app");
		await waitFor(() =>
			expect(mocks.give).toHaveBeenCalledWith({ id: ROBIN_ID, app: PHOTOS }),
		);
		expect(screen.getByText(/Phone · Home network · since today/)).toBeTruthy();
	});

	it("says after signing out of one app that the sign-in page still has them", async () => {
		stored = [guest({ apps: [SPOTIFY], signedIn: true })];
		mocks.signOutApp.mockImplementation(async () => {
			stored = [guest({ apps: [SPOTIFY], signedIn: true, sessions: [] })];
			return ok;
		});
		const { user } = show();
		await click(user, "Sign out of spotify");
		expect(
			await screen.findByText(
				"spotify opens again without a passkey until you sign Robin out everywhere.",
			),
		).toBeTruthy();
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Sign out of spotify" }),
			).toBeNull(),
		);
		expect(screen.getByText("Signed in at the sign-in page")).toBeTruthy();
		expect(screen.queryByText("Not signed in anywhere.")).toBeNull();
		const all = screen.getByRole("button", {
			name: "Sign out everywhere",
		}) as HTMLButtonElement;
		expect(all.disabled).toBe(false);
	});

	it("has nothing to sign out of everywhere only while no sign-in stands", async () => {
		stored = [guest({ sessions: [] })];
		show();
		expect(await screen.findByText("Not signed in anywhere.")).toBeTruthy();
		expect(screen.queryByText("Signed in at the sign-in page")).toBeNull();
		const all = screen.getByRole("button", {
			name: "Sign out everywhere",
		}) as HTMLButtonElement;
		expect(all.disabled).toBe(true);
	});

	it("promises nothing Cloudflare decides, where a public name is behind Cloudflare Access", async () => {
		stored = [guest({ apps: [SPOTIFY], behindAccess: true })];
		const { user } = show();
		expect(
			await screen.findByText(
				"Adding or taking away works at the next request at home and over Tailscale. At a public address Cloudflare decides who gets in.",
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Every sign-in at neod. Passkeys stay. It does not end Cloudflare’s sign-in at a public address.",
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				/At a public address Cloudflare decides who gets in: taking an app away changes nothing there\./,
			),
		).toBeTruthy();
		await click(user, "Take away spotify");
		expect(
			await screen.findByText(
				"At home and over Tailscale, at the next request. At a public address Cloudflare decides.",
			),
		).toBeTruthy();
		expect(screen.queryByText("Works at the next request.")).toBeNull();
		await click(user, "Sign out everywhere");
		expect(
			await screen.findByText(
				"Every sign-in at neod is ended. They can sign in again with a passkey. At a public address Cloudflare decides who gets in; this does not end it there.",
			),
		).toBeTruthy();
		const dialog = screen.getByRole("dialog");
		await click(user, "Sign out everywhere", dialog);
		expect(await screen.findByText("Robin is signed out of neod")).toBeTruthy();
		expect(document.body.textContent).not.toContain("signed out everywhere");
	});

	it("says of a switched off or removed guest only what neod does at a public address", async () => {
		stored = [guest({ behindAccess: true })];
		const { user } = show();
		await click(user, "Switch off");
		const off = await screen.findByRole("dialog", {
			name: "Switch off Robin Example?",
		});
		expect(off.textContent).toContain(
			"They are signed out at neod and can’t sign in. At a public address neod refuses their e-mail address. A live connection that is already open, such as a video stream, may run on for a while.",
		);
		await click(user, "Cancel", off);
		await click(user, "Remove");
		const remove = await screen.findByRole("dialog", {
			name: "Remove Robin Example?",
		});
		expect(remove.textContent).toContain(
			"Their passkeys and their sign-ins at neod are deleted. At a public address neod refuses their e-mail address. You can undo this.",
		);
	});

	it("does not say a removed passkey signs that device out of a public address", async () => {
		stored = [guest({ behindAccess: true })];
		const { user } = show();
		await click(user, "Remove Robin’s phone");
		expect(
			await screen.findByText(
				"Robin can no longer sign in with it, and that device is signed out. At a public address Cloudflare decides who gets in; this does not end it there. It is their only passkey: they will need a new link.",
			),
		).toBeTruthy();
	});

	it("says what it knows of sign-ins as neod's own, and what home and Tailscale still open", async () => {
		stored = [guest({ apps: [SPOTIFY], sessions: [], behindAccess: true })];
		const first = show();
		expect(await screen.findByText("Not signed in at neod.")).toBeTruthy();
		expect(screen.queryByText("Not signed in anywhere.")).toBeNull();
		first.unmount();

		stored = [guest({ apps: [SPOTIFY], signedIn: true, behindAccess: true })];
		const { user } = show();
		expect(
			await screen.findByText(
				"At home and over Tailscale their apps open in that browser without a passkey, until you sign them out everywhere.",
			),
		).toBeTruthy();
		await click(user, "Sign out of spotify");
		expect(
			await screen.findByText(
				"At home and over Tailscale, spotify opens again without a passkey until you sign Robin out everywhere.",
			),
		).toBeTruthy();
	});

	it("does not call an app gone before the list of apps is read", async () => {
		stored = [guest({ apps: [SPOTIFY], sessions: [] })];
		mocks.apps.mockReturnValue(new Promise(() => {}));
		show();
		expect(
			await screen.findByRole("button", { name: "Take away …" }),
		).toBeTruthy();
		expect(
			screen.queryByText("An app that no longer has an address"),
		).toBeNull();
		expect(
			screen.queryByText("No “Sign in with neod” on its address yet"),
		).toBeNull();
	});

	it("says that an app without sign-in asks none", async () => {
		show();
		expect(
			await screen.findByText("No “Sign in with neod” on its address yet"),
		).toBeTruthy();
	});

	it("shows the server's words when something is refused", async () => {
		mocks.take.mockRejectedValue(trpcError("No such guest", "NOT_FOUND"));
		const { user } = show();
		await click(user, "Take away spotify");
		expect(await screen.findByText("No such guest")).toBeTruthy();
	});

	it("lists the passkeys of the backup after switching on, each with a remove button", async () => {
		const laptop = {
			id: "p2",
			name: "Robin’s laptop",
			createdAt: 1,
			lastUsedAt: null,
		};
		const phone = guest().passkeys[0] as GuestView["passkeys"][number];
		stored = [
			guest({
				state: "off",
				sessions: [],
				fromBackup: true,
				passkeys: [phone, laptop],
			}),
		];
		mocks.switchOn.mockImplementation(async () => {
			stored = [guest({ sessions: [], passkeys: [phone, laptop] })];
			return { ok: true, fromBackup: [phone, laptop] };
		});
		mocks.removePasskey.mockImplementation(async () => {
			stored = [guest({ sessions: [], passkeys: [phone] })];
			return ok;
		});
		const { user } = show();
		// looked through while they are off: switching on first would let a removed passkey back in
		expect(
			await screen.findByText(
				/Their passkeys are as in the backup: look through their passkeys below before you switch them on\./,
			),
		).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "Switch on" })[0] as Element,
		);
		const kept = await screen.findByRole("dialog", {
			name: "Passkeys from the backup",
		});
		expect(kept.textContent).toContain(
			"These passkeys are from the backup. Remove the ones that are not in use any more.",
		);
		await click(user, "Remove Robin’s laptop", kept);
		await waitFor(() =>
			expect(mocks.removePasskey).toHaveBeenCalledWith({
				id: ROBIN_ID,
				passkey: "p2",
			}),
		);
		await waitFor(() =>
			expect(
				within(kept).queryByRole("button", { name: "Remove Robin’s laptop" }),
			).toBeNull(),
		);
		expect(
			within(kept).getByRole("button", { name: "Remove Robin’s phone" }),
		).toBeTruthy();
		await click(user, "Done", kept);
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "Passkeys from the backup" }),
			).toBeNull(),
		);
	});

	it("takes away an app whose address is switched off", async () => {
		stored = [
			guest({
				apps: [SPOTIFY],
				away: [{ key: "stack:recipes:x", name: "recipes" }],
			}),
		];
		const { user } = show();
		expect(await screen.findByText("Its address is switched off")).toBeTruthy();
		await click(user, "Take away recipes");
		await waitFor(() =>
			expect(mocks.take).toHaveBeenCalledWith({
				id: ROBIN_ID,
				away: "stack:recipes:x",
			}),
		);
		expect(await screen.findByText("recipes taken away")).toBeTruthy();
	});

	it("shows the list for an unknown or removed guest", async () => {
		const { history } = show("e".repeat(32));
		await waitFor(() =>
			expect(history.location.pathname).toBe("/settings/guests"),
		);
	});

	it("passes axe", async () => {
		const { container } = show();
		await screen.findByText("Passkeys and devices");
		expect((await axe(container)).violations).toEqual([]);
	});

	const outside = () => {
		mocks.features.mockResolvedValue([
			"app-login",
			"app-login.provider",
			"gateway",
		]);
		mocks.outside.mockResolvedValue({
			apps: [
				{
					id: "cf",
					name: "Cloudflare Access",
					people: [ROBIN_ID],
					cloudflare: true,
				},
				{ id: "photos", name: "Photos", people: [], cloudflare: false },
			],
			passkeys: [],
		});
	};

	it("says which apps outside the guest may use, with a link to their page", async () => {
		outside();
		const { container } = show();
		expect(await screen.findByText("Cloudflare Access")).toBeTruthy();
		expect(screen.queryByText("Photos")).toBeNull();
		expect(
			screen
				.getByRole("link", { name: "Change at Sign-in from outside" })
				.getAttribute("href"),
		).toBe("/settings/sign-in-outside");
		expect(
			screen.getByText(/stays signed in there until that ends/),
		).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("says beside switching off what goes on at Cloudflare or in the app", async () => {
		outside();
		const { user } = show();
		await screen.findByText("Cloudflare Access");
		await click(user, "Switch off");
		const ask = await screen.findByRole("dialog", {
			name: "Switch off Robin Example?",
		});
		expect(ask.textContent).toMatch(
			/Somebody who is already signed in at Cloudflare or in the app stays signed in there/,
		);
	});

	it("says it has none of them for a guest who was given none", async () => {
		outside();
		const { user } = show(KIM_ID);
		expect(await screen.findByText("None of the apps there.")).toBeTruthy();
		await click(user, "Switch off");
		const ask = await screen.findByRole("dialog");
		expect(ask.textContent).not.toMatch(/Cloudflare or in the app/);
	});

	it("says nothing about outside without the feature", async () => {
		show();
		await screen.findByText("Passkeys and devices");
		expect(
			screen.queryByRole("link", { name: "Change at Sign-in from outside" }),
		).toBeNull();
		expect(mocks.outside).not.toHaveBeenCalled();
	});
});
