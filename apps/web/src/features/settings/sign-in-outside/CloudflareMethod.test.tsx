import { CF_METHOD_RIGHT, type CfMethodStatus } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { renderAt } from "../guests/test-utils";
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
	name: "neod neo-host",
	held: null,
	waiting: false,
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
		expect(within(dialog).getByText(CF_METHOD_RIGHT)).toBeTruthy();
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

	it("removes it after showing which applications use it", async () => {
		method = at();
		mocks.applications.mockResolvedValue({
			accepting: [],
			naming: [{ id: "a", name: "Uses it" }],
			complete: true,
		});
		critical(mocks.remove);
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
		critical(mocks.remove);
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Remove Cloudflare Access");
		const dialog = await screen.findByRole("dialog", {
			name: "Remove Cloudflare Access?",
		});
		const too = within(dialog).getByRole("checkbox", {
			name: /login method at Cloudflare too/,
		});
		expect((too as HTMLInputElement).checked).toBe(true);
		await press(user, "Remove", dialog);
		await password(user);
		await waitFor(() =>
			expect(mocks.clientRemove).toHaveBeenLastCalledWith({ id: "cf" }),
		);
		expect(mocks.remove).toHaveBeenLastCalledWith({});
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

	it("asks the same when the sign-in page is taken down, and keeps it unless told", async () => {
		method = at();
		const { user } = show();
		await (await card()).findByText(/Set up by neod/);
		await press(user, "Take down");
		const dialog = await screen.findByRole("dialog");
		const too = within(dialog).getByRole("checkbox", {
			name: /login method at Cloudflare too/,
		});
		expect((too as HTMLInputElement).checked).toBe(false);
		await press(user, "Take down", dialog);
		await waitFor(() => expect(mocks.unpublish).toHaveBeenCalled());
		expect(mocks.remove).not.toHaveBeenCalled();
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
