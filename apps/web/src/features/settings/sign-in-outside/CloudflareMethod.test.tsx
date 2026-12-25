import {
	CF_METHOD_RIGHT,
	CF_METHOD_RIGHT_ALLOWS,
	CF_METHOD_RIGHT_LINE,
	CF_METHOD_RIGHT_MISSING,
	CF_ONLY_METHOD,
	CF_SHORT_LIST,
	type CfApplications,
	type CfMethodStatus,
	cfSecretDoubt,
} from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { renderAt } from "../guests/test-utils";
import { LeftPublic } from "./LeftPublic";
import type { Outside } from "./queries";
import { SignInOutsidePage } from "./SignInOutsidePage";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	status: vi.fn(),
	unpublish: vi.fn(),
	clientNewSecret: vi.fn(),
	clientRemove: vi.fn(),
	method: vi.fn(),
	applications: vi.fn(),
	setUp: vi.fn(),
	repair: vi.fn(),
	remove: vi.fn(),
	forget: vi.fn(),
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
			unpublish: { mutate: mocks.unpublish },
			clientNewSecret: { mutate: mocks.clientNewSecret },
			clientRemove: { mutate: mocks.clientRemove },
			cloudflareMethod: { query: mocks.method },
			cloudflareApplications: { query: mocks.applications },
			cloudflareSetUp: { mutate: mocks.setUp },
			cloudflareRepair: { mutate: mocks.repair },
			cloudflareRemove: { mutate: mocks.remove },
			cloudflareForget: { mutate: mocks.forget },
		},
	},
}));

const HOST = "signin.example.com";
const status: Outside = {
	name: HOST,
	base: "example.com",
	panel: window.location.origin,
	broken: null,
	issuer: `https://${HOST}`,
	authorizeUrl: `https://${HOST}/authorize`,
	tokenUrl: `https://${HOST}/token`,
	keysUrl: `https://${HOST}/jwks`,
	apps: [
		{
			id: "cf",
			name: "Cloudflare Access",
			redirectUris: [
				"https://example-team.cloudflareaccess.com/cdn-cgi/access/callback",
			],
			people: [],
			createdAt: 1,
			cloudflare: true,
		},
	],
	passkeys: [],
	enabled: true,
	ownerEmail: true,
	restoredAt: null,
	checked: null,
};

const at = (over: Partial<CfMethodStatus> = {}): CfMethodStatus => ({
	state: "ready",
	app: "cf",
	orphan: false,
	byNeod: true,
	fields: [],
	added: [],
	keeps: [HOST],
	name: "neod neo-host",
	held: null,
	waiting: false,
	unsure: null,
	problem: null,
	...over,
});
const none = (over: Partial<CfMethodStatus> = {}) =>
	at({ state: "not-set-up", byNeod: false, name: null, ...over });

let method: CfMethodStatus | null;
const ok = { ok: true };
const critical = (mock: ReturnType<typeof vi.fn>, answer: unknown = ok) => {
	let given = 0;
	mock.mockImplementation(async () => {
		if (mocks.confirm.mock.calls.length <= given) throw confirmRequiredError();
		given += 1;
		return answer;
	});
};

beforeEach(() => {
	method = none();
	for (const m of Object.values(mocks)) m.mockReset().mockResolvedValue(ok);
	mocks.features.mockResolvedValue([
		"gateway",
		"app-login",
		"app-login.provider",
	]);
	mocks.list.mockResolvedValue([]);
	mocks.status.mockResolvedValue(status);
	mocks.method.mockImplementation(async () => method);
	mocks.applications.mockResolvedValue({
		accepting: [],
		naming: [],
		only: [],
		complete: true,
	});
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockResolvedValue({ enabled: false });
});

const show = () =>
	renderAt("/settings/sign-in-outside", () => <SignInOutsidePage />);
type User = ReturnType<typeof show>["user"];

const card = async () =>
	within(
		(
			await screen.findByRole("heading", { name: "Cloudflare’s login method" })
		).closest(".card") as HTMLElement,
	);
const press = (user: User, name: string | RegExp, inside?: HTMLElement) =>
	user.click((inside ? within(inside) : screen).getByRole("button", { name }));
/** The window's button waits until the applications are read. */
const ready = (dialog: HTMLElement, name: string) =>
	waitFor(() =>
		expect(
			(within(dialog).getByRole("button", { name }) as HTMLButtonElement)
				.disabled,
		).toBe(false),
	);
const password = async (user: User) => {
	const dialog = await screen.findByRole("dialog", {
		name: "Confirm it's you",
	});
	await user.type(within(dialog).getByLabelText("Password"), "pw");
	await press(user, "Confirm", dialog);
};

describe("Cloudflare’s login method", () => {
	it("shows the applications that accept every method and sets up after the owner's yes and the password", async () => {
		critical(mocks.setUp, at());
		mocks.applications.mockResolvedValue({
			accepting: [{ id: "wiki", name: "Wiki" }],
			naming: [],
			only: [],
			complete: true,
		});
		const { user } = show();
		await press(
			user,
			"Set it up at Cloudflare",
			(
				await screen.findByRole("heading", {
					name: "Cloudflare’s login method",
				})
			).closest(".card") as HTMLElement,
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Set it up at Cloudflare",
		});
		expect(await within(dialog).findByText("Wiki")).toBeTruthy();
		// one line says which right and where; what it allows is folded away
		expect(within(dialog).getByText(CF_METHOD_RIGHT_LINE)).toBeTruthy();
		const fold = within(dialog)
			.getByText("What this right allows")
			.closest("details") as HTMLDetailsElement;
		expect(fold.open).toBe(false);
		expect(within(fold).getByText(CF_METHOD_RIGHT_ALLOWS)).toBeTruthy();
		const go = within(dialog).getByRole("button", { name: "Set it up" });
		expect((go as HTMLButtonElement).disabled).toBe(true);
		await user.click(within(dialog).getByRole("checkbox"));
		method = at();
		await user.click(go);
		await password(user);
		await waitFor(() =>
			expect(mocks.setUp).toHaveBeenLastCalledWith({
				id: "cf",
				seen: ["wiki"],
				partial: false,
			}),
		);
		expect(await screen.findByText(/Set up by neod/)).toBeTruthy();
	});

	it("says it when the list may be short, and sends that the owner saw it", async () => {
		critical(mocks.setUp, at());
		mocks.applications.mockResolvedValue({
			accepting: [],
			naming: [],
			only: [],
			complete: false,
		});
		const { user } = show();
		await press(
			user,
			"Set it up at Cloudflare",
			(
				await screen.findByRole("heading", {
					name: "Cloudflare’s login method",
				})
			).closest(".card") as HTMLElement,
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			await within(dialog).findByText(/could not read all your applications/),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("checkbox"));
		await press(user, "Set it up", dialog);
		await password(user);
		await waitFor(() =>
			expect(mocks.setUp).toHaveBeenLastCalledWith({
				id: "cf",
				seen: [],
				partial: true,
			}),
		);
	});

	it("keeps what Cloudflare refused in the window", async () => {
		mocks.setUp.mockRejectedValue(
			trpcError(`Cloudflare refused it. ${CF_METHOD_RIGHT}`, "FORBIDDEN"),
		);
		const { user } = show();
		await (await card()).findByRole("button", {
			name: "Set it up at Cloudflare",
		});
		await press(user, "Set it up at Cloudflare");
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText(
			"No application accepts every login method.",
		);
		await press(user, "Set it up", dialog);
		expect((await within(dialog).findByRole("alert")).textContent).toContain(
			"Cloudflare refused it",
		);
	});

	it("keeps the way by hand below, folded", async () => {
		const { container } = show();
		const inside = await card();
		const fold = container.querySelector(
			"details.so-hand",
		) as HTMLDetailsElement;
		expect(fold.open).toBe(false);
		expect(inside.getByText("Do it by hand")).toBeTruthy();
		expect(within(fold).getByText(`https://${HOST}/jwks`)).toBeTruthy();
		expect(within(fold).getByText("cf")).toBeTruthy();
	});

	it("names the changed fields and repairs after the password", async () => {
		method = at({ state: "changed", fields: ["Token URL", "PKCE"] });
		critical(mocks.repair, at());
		const { user } = show();
		const inside = await card();
		expect(await inside.findByText(/Token URL, PKCE/)).toBeTruthy();
		await user.click(inside.getByRole("button", { name: "Repair" }));
		await press(user, "Repair", await screen.findByRole("dialog"));
		await password(user);
		await waitFor(() => expect(mocks.repair).toHaveBeenLastCalledWith({}));
	});

	it("asks for a second yes where neod holds back", async () => {
		method = at({ held: "other-server" });
		critical(mocks.repair, at());
		const { user } = show();
		const inside = await card();
		expect(await inside.findByText("Made on another server")).toBeTruthy();
		await user.click(inside.getByRole("button", { name: "Repair" }));
		const dialog = await screen.findByRole("dialog");
		const go = within(dialog).getByRole("button", { name: "Repair" });
		expect((go as HTMLButtonElement).disabled).toBe(true);
		await user.click(within(dialog).getByRole("checkbox"));
		await user.click(go);
		await password(user);
		await waitFor(() =>
			expect(mocks.repair).toHaveBeenLastCalledWith({ takeOver: true }),
		);
	});

	it("says when Cloudflare does not have the new secret", async () => {
		method = at({ waiting: true, problem: "Cloudflare did not answer." });
		show();
		const inside = await card();
		expect(
			await inside.findByText("Cloudflare does not have the new secret yet"),
		).toBeTruthy();
		expect(inside.getByText(/Cloudflare did not answer\./)).toBeTruthy();
	});

	it("offers nothing for one made by hand", async () => {
		method = none({ state: "by-hand" });
		show();
		const inside = await card();
		expect(await inside.findByText(/Set up by hand/)).toBeTruthy();
		expect(inside.queryByRole("button", { name: /Set it up/ })).toBeNull();
		expect(inside.queryByRole("button", { name: /Remove/ })).toBeNull();
	});

	const apps = (over: Partial<CfApplications> = {}): CfApplications => ({
		accepting: [],
		naming: [],
		only: [],
		complete: true,
		...over,
	});
	const wiki = [{ id: "wiki", name: "Team wiki" }];
	const stays = [
		[
			"an application names only it",
			apps({ naming: wiki, only: wiki }),
			CF_ONLY_METHOD,
		],
		["the list cannot be read", apps({ complete: false }), CF_SHORT_LIST],
	] as const;

	for (const [why, found, said] of stays) {
		it(`does not let it be removed while ${why}`, async () => {
			method = at();
			mocks.applications.mockResolvedValue(found);
			const { user } = show();
			await user.click(
				await (await card()).findByRole("button", {
					name: "Remove from Cloudflare",
				}),
			);
			const dialog = await screen.findByRole("dialog");
			expect(await within(dialog).findByText(said)).toBeTruthy();
			for (const app of found.only)
				expect(within(dialog).getByText(app.name)).toBeTruthy();
			const go = within(dialog).getByRole("button", {
				name: "Remove from Cloudflare",
			});
			expect((go as HTMLButtonElement).disabled).toBe(true);
		});

		it(`removes the app and leaves the method standing when ${why}`, async () => {
			method = at();
			mocks.applications.mockResolvedValue(found);
			const { user } = show();
			await (await card()).findByText(/Set up by neod/);
			await press(user, "Remove Cloudflare Access");
			const dialog = await screen.findByRole("dialog");
			expect(
				await within(dialog).findByText("The login method stays at Cloudflare"),
			).toBeTruthy();
			expect(within(dialog).queryByRole("checkbox")).toBeNull();
			await press(user, "Remove", dialog);
			await waitFor(() =>
				expect(mocks.clientRemove).toHaveBeenLastCalledWith({ id: "cf" }),
			);
			expect(mocks.remove).not.toHaveBeenCalled();
			expect(
				await screen.findByText(
					"Removed. The login method stays at Cloudflare.",
				),
			).toBeTruthy();
		});

		it(`takes the page down and leaves the method standing when ${why}`, async () => {
			method = at();
			mocks.applications.mockResolvedValue(found);
			const { user } = show();
			await (await card()).findByText(/Set up by neod/);
			await press(user, "Take down");
			const dialog = await screen.findByRole("dialog");
			await within(dialog).findByText("The login method stays at Cloudflare");
			await press(user, "Take down", dialog);
			await waitFor(() => expect(mocks.unpublish).toHaveBeenCalled());
			expect(mocks.remove).not.toHaveBeenCalled();
			expect(
				await screen.findByText(
					"The sign-in page is down. The login method stays at Cloudflare.",
				),
			).toBeTruthy();
		});
	}

	it("does the same where the feature is off and only the name is left", async () => {
		mocks.features.mockResolvedValue(["gateway", "app-login"]);
		method = at();
		mocks.applications.mockResolvedValue(apps({ naming: wiki, only: wiki }));
		const { user } = renderAt("/settings", () => <LeftPublic />);
		await screen.findByText("The sign-in page still has a public name");
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("The login method stays at Cloudflare");
		await press(user, "Take down", dialog);
		await waitFor(() => expect(mocks.unpublish).toHaveBeenCalled());
		expect(mocks.remove).not.toHaveBeenCalled();
	});

	it("says why where neod kept it after all", async () => {
		method = at();
		critical(mocks.remove, { removed: false, reason: CF_ONLY_METHOD });
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Remove Cloudflare Access");
		const dialog = await screen.findByRole("dialog");
		await ready(dialog, "Remove");
		await press(user, "Remove", dialog);
		await password(user);
		expect(await screen.findByText(CF_ONLY_METHOD)).toBeTruthy();
		expect(mocks.clientRemove).toHaveBeenCalled();
	});

	it("removes it after showing which applications use it", async () => {
		method = at();
		mocks.applications.mockResolvedValue(
			apps({ naming: [{ id: "a", name: "Uses it" }] }),
		);
		critical(mocks.remove, { removed: true, reason: null });
		const { user } = show();
		const inside = await card();
		await user.click(
			await inside.findByRole("button", { name: "Remove from Cloudflare" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText("Uses it")).toBeTruthy();
		await press(user, "Remove from Cloudflare", dialog);
		await password(user);
		await waitFor(() => expect(mocks.remove).toHaveBeenLastCalledWith({}));
	});

	it("asks whether to remove it too when the app is removed", async () => {
		method = at();
		critical(mocks.remove, { removed: true, reason: null });
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Remove Cloudflare Access");
		const dialog = await screen.findByRole("dialog", {
			name: "Remove Cloudflare Access?",
		});
		const too = await within(dialog).findByRole("checkbox", {
			name: /login method at Cloudflare too/,
		});
		expect((too as HTMLInputElement).checked).toBe(true);
		await ready(dialog, "Remove");
		await press(user, "Remove", dialog);
		await password(user);
		await waitFor(() =>
			expect(mocks.clientRemove).toHaveBeenLastCalledWith({ id: "cf" }),
		);
		expect(mocks.remove).toHaveBeenLastCalledWith({ orKeep: true });
	});

	it("does not offer to remove one that neod may not touch any more", async () => {
		method = at({ state: "not-ours" });
		const { user } = show();
		await (await card()).findByText(/leaves it alone/);
		await press(user, "Remove Cloudflare Access");
		await waitFor(() =>
			expect(mocks.clientRemove).toHaveBeenLastCalledWith({ id: "cf" }),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("asks the same when the sign-in page is taken down, with the box ticked", async () => {
		method = at();
		critical(mocks.remove, { removed: true, reason: null });
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		const too = await within(dialog).findByRole("checkbox", {
			name: /login method at Cloudflare too/,
		});
		expect((too as HTMLInputElement).checked).toBe(true);
		await ready(dialog, "Take down");
		await press(user, "Take down", dialog);
		await password(user);
		await waitFor(() => expect(mocks.unpublish).toHaveBeenCalled());
		expect(mocks.remove).toHaveBeenLastCalledWith({ orKeep: true });
	});

	it("keeps it where the box is unticked, and says that the name stays taken", async () => {
		method = at();
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("checkbox", {
				name: /login method at Cloudflare too/,
			}),
		);
		expect(
			within(dialog).getByText(
				/neod keeps signin\.example\.com while the login method stands/,
			),
		).toBeTruthy();
		await press(user, "Take down", dialog);
		await waitFor(() => expect(mocks.unpublish).toHaveBeenCalled());
		expect(mocks.remove).not.toHaveBeenCalled();
	});

	it("does not tick the box where neod holds back", async () => {
		method = at({ held: "restore" });
		const { user } = show();
		await (await card()).findByText("neod was restored");
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		const too = await within(dialog).findByRole("checkbox", {
			name: /login method at Cloudflare too/,
		});
		expect((too as HTMLInputElement).checked).toBe(false);
	});

	it("says what to do first for one made by hand", async () => {
		method = none({ state: "by-hand" });
		const { user } = show();
		await (await card()).findByText(/Set up by hand/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(
				"Remove the login method at Cloudflare before you take this page down, or before you use its name for something else.",
			),
		).toBeTruthy();
	});

	it("says nothing of it where Cloudflare holds none for the app", async () => {
		method = none();
		const { user } = show();
		await (await card()).findByText(/Not set up/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).queryByText(/before you take this page down/),
		).toBeNull();
	});

	it("names the name that is free after forgetting, and asks for the password", async () => {
		method = at({ state: "unknown", keeps: ["old.example.com"] });
		critical(mocks.forget);
		const { user } = show();
		await user.click(
			await (await card()).findByRole("button", { name: "Let neod forget it" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Let neod forget the login method?",
		});
		expect(
			within(dialog).getByText(
				"Afterwards the name of the sign-in page (old.example.com) is free. Remove the login method at Cloudflare first.",
			),
		).toBeTruthy();
		await press(user, "Forget it", dialog);
		await password(user);
		await waitFor(() => expect(mocks.forget).toHaveBeenCalledTimes(2));
	});

	it("names the name neod keeps, not the page's name of today", async () => {
		method = at({ keeps: ["old.example.com"] });
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		await user.click(
			await within(dialog).findByRole("checkbox", {
				name: /login method at Cloudflare too/,
			}),
		);
		expect(
			within(dialog).getByText(
				/neod keeps old\.example\.com while the login method stands/,
			),
		).toBeTruthy();
	});

	it("does not say to press Repair where there is no such button", async () => {
		method = at({ state: "unknown", unsure: "old", problem: "No key." });
		show();
		const inside = await card();
		expect(await inside.findByText("New secret not confirmed")).toBeTruthy();
		expect(inside.queryByText(/press Repair/i)).toBeNull();
	});

	for (const [where, open] of [
		["on its page", () => show()],
		[
			"with the feature off",
			() => {
				mocks.features.mockResolvedValue(["gateway", "app-login"]);
				mocks.status.mockResolvedValue({ ...status, name: null });
				return renderAt("/settings", () => <LeftPublic />);
			},
		],
	] as const) {
		it(`lets neod forget one that setting up never made, ${where}`, async () => {
			method = at({ state: "not-set-up" });
			critical(mocks.forget);
			const { user } = open();
			await user.click(
				await (await card()).findByRole("button", {
					name: "Let neod forget it",
				}),
			);
			await password(user);
			await waitFor(() => expect(mocks.forget).toHaveBeenCalledTimes(2));
		});
	}

	it("keeps the card beside the banner where a name is left and the feature is off", async () => {
		mocks.features.mockResolvedValue(["gateway", "app-login"]);
		method = at();
		renderAt("/settings", () => <LeftPublic />);
		await screen.findByText("The sign-in page still has a public name");
		expect(
			(await card()).getByRole("button", { name: "Remove from Cloudflare" }),
		).toBeTruthy();
	});

	const leftOver = () => {
		mocks.features.mockResolvedValue(["gateway", "app-login"]);
		mocks.status.mockResolvedValue({ ...status, name: null });
		renderAt("/settings", () => <LeftPublic />);
	};

	for (const state of ["gone", "unfinished"] as const) {
		it(`names Set it up again where that is the button (${state})`, async () => {
			method = at({ state, waiting: true, unsure: "both" });
			show();
			const inside = await card();
			expect(
				await inside.findByText(/Press Set it up again to finish it\./),
			).toBeTruthy();
			expect(inside.queryByText(/press Repair/i)).toBeNull();
		});
	}

	it("says to put the page online before pressing a button that waits for it", async () => {
		mocks.status.mockResolvedValue({ ...status, name: null });
		method = at({ waiting: true, unsure: "both" });
		show();
		const inside = await card();
		expect(
			await inside.findByText(
				/Put the sign-in page online, then press Repair\./,
			),
		).toBeTruthy();
	});

	for (const [what, over, unsaid] of [
		["its own line", {}, /Repair puts/],
		["a change at Cloudflare", { state: "changed" }, /Repair puts/],
		[
			"a refused secret",
			{ waiting: true, problem: CF_METHOD_RIGHT_MISSING },
			/Repair says how/,
		],
	] as const) {
		it(`does not speak of Repair in ${what} where there is no such button`, async () => {
			method = at(over);
			leftOver();
			const inside = await card();
			await inside.findByRole("button", { name: "Remove from Cloudflare" });
			expect(inside.queryByText(unsaid)).toBeNull();
		});
	}

	it("shows the card where the page is down and neod's login method is left", async () => {
		mocks.features.mockResolvedValue(["gateway", "app-login"]);
		mocks.status.mockResolvedValue({ ...status, name: null });
		method = at();
		critical(mocks.remove, { removed: true, reason: null });
		const { user } = renderAt("/settings", () => <LeftPublic />);
		const inside = await card();
		expect(inside.queryByRole("button", { name: "Repair" })).toBeNull();
		await user.click(
			await inside.findByRole("button", { name: "Remove from Cloudflare" }),
		);
		const dialog = await screen.findByRole("dialog");
		await ready(dialog, "Remove from Cloudflare");
		await press(user, "Remove from Cloudflare", dialog);
		await password(user);
		await waitFor(() => expect(mocks.remove).toHaveBeenCalled());
	});

	const DOUBT = "New secret not confirmed";

	it.each([
		["both", /neod accepts the old and the new secret/],
		["old", /may fail until you press Repair/],
	] as const)(
		"says that it does not know which secret is there (%s)",
		async (unsure, said) => {
			method = at({ waiting: true, unsure });
			show();
			const inside = await card();
			expect(await inside.findByText(DOUBT)).toBeTruthy();
			expect(inside.getByText(said)).toBeTruthy();
			expect(inside.getByRole("button", { name: "Repair" })).toBeTruthy();
			expect(inside.queryByText(/The old one stays in use/)).toBeNull();
		},
	);

	it("does not say that Cloudflare has a new secret it did not confirm", async () => {
		method = at();
		critical(mocks.clientNewSecret, {
			secret: null,
			applied: false,
			problem: cfSecretDoubt("both", "Repair"),
		});
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "New secret for Cloudflare Access");
		await password(user);
		expect(
			await screen.findByText("Cloudflare has not confirmed the new secret"),
		).toBeTruthy();
	});

	it.each([
		["nothing waits", {}, /can no longer change or remove it/],
		["a secret waits", { waiting: true }, /is thrown away/],
		[
			"neod is unsure",
			{ waiting: true, unsure: "both" },
			/signing in may fail/,
		],
	] as const)(
		"asks before it forgets where it cannot read Cloudflare and %s",
		async (_name, over, said) => {
			method = at({ state: "unknown", problem: "No key.", ...over });
			const { user } = show();
			await user.click(
				await (await card()).findByRole("button", {
					name: "Let neod forget it",
				}),
			);
			const dialog = await screen.findByRole("dialog", {
				name: "Let neod forget the login method?",
			});
			expect(within(dialog).getByText(said)).toBeTruthy();
			expect(mocks.forget).not.toHaveBeenCalled();
			await press(user, "Forget it", dialog);
			await waitFor(() => expect(mocks.forget).toHaveBeenCalled());
		},
	);

	it("says so and offers to forget where it cannot tell whether it made the one there", async () => {
		method = at({ state: "by-hand" });
		show();
		const inside = await card();
		expect(
			await inside.findByText("neod cannot tell whether it made this one"),
		).toBeTruthy();
		expect(inside.queryByText(/Set up by hand/)).toBeNull();
		expect(
			inside.getByRole("button", { name: "Let neod forget it" }),
		).toBeTruthy();
	});

	it("names what was added at Cloudflare before a Repair drops it", async () => {
		method = at({ added: ["SCIM", "directory_id"] });
		const { user } = show();
		await user.click(
			await (await card()).findByRole("button", { name: "Repair" }),
		);
		expect(
			within(await screen.findByRole("dialog")).getByText(
				/drops what was added there: SCIM, directory_id/,
			),
		).toBeTruthy();
	});

	it("names it before a new secret too", async () => {
		method = at({ added: ["SCIM"] });
		critical(mocks.clientNewSecret, {
			secret: null,
			applied: true,
			problem: null,
		});
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "New secret for Cloudflare Access");
		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(
			within(dialog).getByText(/drops what was added there: SCIM/),
		).toBeTruthy();
	});

	it("gives a new secret to Cloudflare without showing one", async () => {
		method = at();
		critical(mocks.clientNewSecret, {
			secret: null,
			applied: true,
			problem: null,
		});
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "New secret for Cloudflare Access");
		await password(user);
		expect(
			await screen.findByText("Cloudflare has the new secret"),
		).toBeTruthy();
		expect(screen.queryByRole("dialog", { name: /Copy this/ })).toBeNull();
	});

	it("has no accessibility violations", async () => {
		method = at({ state: "changed", fields: ["PKCE"], waiting: true });
		const { container } = show();
		await (await card()).findByText(/PKCE/);
		expect((await axe(container)).violations).toEqual([]);
	});
});
