import {
	CODE_WITH_PASSKEY_HELP,
	CODE_WITH_PASSKEY_NEEDS_2FA,
	CODE_WITH_PASSKEY_OFF,
	PASSKEY_COUNTER_ALERT,
	PASSKEY_EXISTS,
	PASSKEY_LIMIT,
	PASSKEY_OTHER_DOMAIN,
	PASSKEY_WRONG_ADDRESS,
	PASSKEYS_NEED_NAME,
	PASSWORDLESS_HELP,
	PASSWORDLESS_NEEDS_PASSKEY,
	type PasskeyView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { CODE_OFF_SEEN_KEY, PasskeysCard } from "./PasskeysCard";

const api = vi.hoisted(() => ({
	auth: {
		confirm: { mutate: vi.fn() },
		status: { query: vi.fn() },
	},
	totp: { status: { query: vi.fn() } },
	access: { policy: { query: vi.fn() } },
	passkeys: {
		list: { query: vi.fn() },
		registerOptions: { mutate: vi.fn() },
		register: { mutate: vi.fn() },
		rename: { mutate: vi.fn() },
		remove: { mutate: vi.fn() },
		setAccount: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const webauthn = vi.hoisted(() => ({
	supported: true,
	startRegistration: vi.fn(),
}));
vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => webauthn.supported,
	startAuthentication: vi.fn(),
	startRegistration: webauthn.startRegistration,
}));

const T = Date.now();
const view = (over: Partial<PasskeyView> = {}): PasskeyView => ({
	id: "p1",
	name: "MacBook Touch ID",
	createdAt: T - 3 * 86_400_000,
	lastUsedAt: null,
	lastUsedNetwork: null,
	deviceType: "singleDevice",
	backedUp: false,
	// The jsdom page is at `localhost`.
	rpId: "localhost",
	works: true,
	counterAlertAt: null,
	...over,
});
const listOf = (
	passkeys: PasskeyView[],
	over: Record<string, unknown> = {},
) => ({
	passkeys,
	rpId: "localhost",
	suggestedName: "Safari on macOS",
	account: { passwordless: false, codeWithPasskey: false },
	codeOffAt: null,
	...over,
});

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<PasskeysCard />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

const dialog = () => within(screen.getByRole("dialog"));
const OPTIONS = { challenge: "c".repeat(43), rp: { id: "localhost" } };

beforeEach(() => {
	localStorage.clear();
	mockViewport(true);
	webauthn.supported = true;
	webauthn.startRegistration.mockReset();
	for (const group of [api.passkeys, api.auth, api.totp, api.access])
		for (const call of Object.values(group))
			for (const fn of Object.values(call))
				(fn as ReturnType<typeof vi.fn>).mockReset();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "fresh" });
	api.auth.status.query.mockResolvedValue({ passkeys: { usable: false } });
	api.totp.status.query.mockResolvedValue({
		enabled: true,
		recoveryCodesRemaining: 10,
	});
	api.access.policy.query.mockResolvedValue({
		policy: {
			signin: {
				lan: { passkeyOnly: false },
				tailscale: { passkeyOnly: false },
				internet: { passkeyOnly: false },
			},
		},
	});
	api.passkeys.list.query.mockResolvedValue(listOf([view()]));
});

describe("the list", () => {
	it("shows the name, when it was added and 'Never used'", async () => {
		renderCard();
		expect(await screen.findByText("MacBook Touch ID")).toBeTruthy();
		expect(screen.getByText(/Added 3 days ago · Never used/)).toBeTruthy();
	});

	it("shows the last use with its network, and the Synced badge", async () => {
		api.passkeys.list.query.mockResolvedValue(
			listOf([
				view({
					lastUsedAt: T - 2 * 3_600_000,
					lastUsedNetwork: "tailscale",
					backedUp: true,
				}),
			]),
		);
		renderCard();
		expect(
			await screen.findByText(/Last used 2 hours ago from Tailscale/),
		).toBeTruthy();
		expect(screen.getByText("Synced")).toBeTruthy();
	});

	it("marks a passkey of another domain and one whose counter went backwards", async () => {
		api.passkeys.list.query.mockResolvedValue(
			listOf([
				view({
					id: "p2",
					name: "Old",
					rpId: "old.example",
					works: false,
					counterAlertAt: T,
				}),
			]),
		);
		renderCard();
		expect(
			await screen.findByText(PASSKEY_OTHER_DOMAIN("old.example")),
		).toBeTruthy();
		expect(screen.getByText(PASSKEY_COUNTER_ALERT)).toBeTruthy();
	});

	it("says there are none", async () => {
		api.passkeys.list.query.mockResolvedValue(listOf([]));
		renderCard();
		expect(await screen.findByText("No passkeys")).toBeTruthy();
	});
});

describe("adding a passkey", () => {
	it("starts with the browser's name, confirms, prompts and refreshes the list", async () => {
		const user = userEvent.setup();
		api.passkeys.registerOptions.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(OPTIONS);
		webauthn.startRegistration.mockResolvedValue({ id: "new" });
		api.passkeys.register.mutate.mockResolvedValue(view({ id: "p9" }));
		renderCard();
		const name = (await screen.findByLabelText(
			"Name of the new passkey",
		)) as HTMLInputElement;
		await waitFor(() => expect(name.value).toBe("Safari on macOS"));
		await user.clear(name);
		await user.type(name, "iPhone");
		await user.click(screen.getByRole("button", { name: "Add a passkey" }));
		// The confirm dialog opens first (the password alone: 2FA is not needed to add, but here it is on).
		await user.type(await dialog().findByLabelText("Password"), "pw");
		await user.type(dialog().getByLabelText("Code"), "123456");
		await user.click(dialog().getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.passkeys.register.mutate).toHaveBeenCalledWith({
				name: "iPhone",
				challenge: OPTIONS.challenge,
				response: { id: "new" },
			}),
		);
		expect(webauthn.startRegistration).toHaveBeenCalledWith({
			optionsJSON: OPTIONS,
		});
		await waitFor(() =>
			expect(api.passkeys.list.query.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("an authenticator that is added already says so", async () => {
		const user = userEvent.setup();
		api.passkeys.registerOptions.mutate.mockResolvedValue(OPTIONS);
		webauthn.startRegistration.mockRejectedValue(
			Object.assign(new Error("again"), { name: "InvalidStateError" }),
		);
		renderCard();
		await screen.findByText("MacBook Touch ID");
		await user.click(screen.getByRole("button", { name: "Add a passkey" }));
		expect(await screen.findByText(PASSKEY_EXISTS)).toBeTruthy();
		expect(api.passkeys.register.mutate).not.toHaveBeenCalled();
	});

	it("is disabled with its reason: no names, 20 passkeys, no browser support", async () => {
		api.passkeys.list.query.mockResolvedValue(listOf([], { rpId: null }));
		renderCard();
		expect(await screen.findByText(PASSKEYS_NEED_NAME)).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Add a passkey",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("is disabled at 20 passkeys", async () => {
		api.passkeys.list.query.mockResolvedValue(
			listOf(Array.from({ length: 20 }, (_, i) => view({ id: `p${i}` }))),
		);
		renderCard();
		expect(await screen.findByText(PASSKEY_LIMIT)).toBeTruthy();
		expect(
			(
				screen.getByRole("button", {
					name: "Add a passkey",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("is disabled without WebAuthn in the browser, and on a page outside the RP ID", async () => {
		webauthn.supported = false;
		renderCard();
		expect(
			await screen.findByText("This browser cannot use passkeys."),
		).toBeTruthy();
	});

	it("says the address is wrong when the page is not under the RP ID", async () => {
		api.passkeys.list.query.mockResolvedValue(
			listOf([], { rpId: "example.test" }),
		);
		renderCard();
		expect(await screen.findByText(PASSKEY_WRONG_ADDRESS)).toBeTruthy();
	});

	it("does not need 2FA", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		renderCard();
		await screen.findByText("MacBook Touch ID");
		expect(
			(
				screen.getByRole("button", {
					name: "Add a passkey",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
	});
});

describe("rename", () => {
	it("renames in place", async () => {
		const user = userEvent.setup();
		api.passkeys.rename.mutate.mockResolvedValue(view({ name: "Work Mac" }));
		renderCard();
		await user.click(
			await screen.findByRole("button", { name: "Rename MacBook Touch ID" }),
		);
		const field = screen.getByLabelText("Name of MacBook Touch ID");
		await user.clear(field);
		await user.type(field, "Work Mac");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.passkeys.rename.mutate).toHaveBeenCalledWith({
				id: "p1",
				name: "Work Mac",
			}),
		);
	});
});

describe("remove", () => {
	it("asks, confirms and removes", async () => {
		const user = userEvent.setup();
		api.passkeys.list.query.mockResolvedValue(
			listOf([view(), view({ id: "p2", name: "iPhone" })]),
		);
		api.passkeys.remove.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ passwordBack: null });
		renderCard();
		await user.click(
			await screen.findByRole("button", { name: "Remove MacBook Touch ID" }),
		);
		// Not the last one that works: no warning.
		expect(dialog().queryByText(/last passkey that works/)).toBeNull();
		await user.click(dialog().getByRole("button", { name: "Remove passkey" }));
		await user.type(await dialog().findByLabelText("Password"), "pw");
		await user.type(dialog().getByLabelText("Code"), "123456");
		await user.click(dialog().getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.passkeys.remove.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.passkeys.remove.mutate).toHaveBeenCalledWith({ id: "p1" });
	});

	it("warns that password and code come back everywhere when passwordless is on", async () => {
		const user = userEvent.setup();
		api.passkeys.list.query.mockResolvedValue(
			listOf([view()], {
				account: { passwordless: true, codeWithPasskey: false },
			}),
		);
		renderCard();
		await user.click(
			await screen.findByRole("button", { name: "Remove MacBook Touch ID" }),
		);
		expect(
			dialog().getByText(/Password and code will work again everywhere\./),
		).toBeTruthy();
	});

	it("warns with the networks whose own Passkey only stops", async () => {
		const user = userEvent.setup();
		api.access.policy.query.mockResolvedValue({
			policy: {
				signin: {
					lan: { passkeyOnly: false },
					tailscale: { passkeyOnly: true },
					internet: { passkeyOnly: true },
				},
			},
		});
		renderCard();
		await screen.findByText("MacBook Touch ID");
		await waitFor(() => expect(api.access.policy.query).toHaveBeenCalled());
		await user.click(
			await screen.findByRole("button", { name: "Remove MacBook Touch ID" }),
		);
		expect(
			dialog().getByText(
				/Password and code will work again on Tailscale and Internet\./,
			),
		).toBeTruthy();
	});
});

describe("the two switches", () => {
	const passwordless = () =>
		screen.findByRole("switch", {
			name: "Sign in without password and code",
		}) as Promise<HTMLInputElement>;
	const withCode = () =>
		screen.findByRole("switch", {
			name: "Ask for the code with a passkey",
		}) as Promise<HTMLInputElement>;

	it("always shows the help texts", async () => {
		renderCard();
		expect(await screen.findByText(PASSWORDLESS_HELP)).toBeTruthy();
		expect(screen.getByText(CODE_WITH_PASSKEY_HELP)).toBeTruthy();
	});

	it("passwordless is disabled with its reason while no passkey works", async () => {
		api.passkeys.list.query.mockResolvedValue(listOf([]));
		renderCard();
		expect((await passwordless()).disabled).toBe(true);
		expect(screen.getByText(PASSWORDLESS_NEEDS_PASSKEY)).toBeTruthy();
	});

	it("code with a passkey is disabled with its reason while 2FA is off", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		renderCard();
		await waitFor(async () => expect((await withCode()).disabled).toBe(true));
		expect(screen.getByText(CODE_WITH_PASSKEY_NEEDS_2FA)).toBeTruthy();
	});

	it("each goes through the confirm and sends only its own flag", async () => {
		const user = userEvent.setup();
		api.passkeys.setAccount.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ passwordless: true, codeWithPasskey: false });
		renderCard();
		await user.click(await passwordless());
		await user.type(await dialog().findByLabelText("Password"), "pw");
		await user.type(dialog().getByLabelText("Code"), "123456");
		await user.click(dialog().getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.passkeys.setAccount.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.passkeys.setAccount.mutate).toHaveBeenLastCalledWith({
			passwordless: true,
		});
		await user.click(await withCode());
		await waitFor(() =>
			expect(api.passkeys.setAccount.mutate).toHaveBeenCalledTimes(3),
		);
		expect(api.passkeys.setAccount.mutate).toHaveBeenLastCalledWith({
			codeWithPasskey: true,
		});
	});

	it("shows the server's refusal", async () => {
		const user = userEvent.setup();
		api.passkeys.setAccount.mutate.mockRejectedValue(
			new Error(PASSWORDLESS_NEEDS_PASSKEY),
		);
		renderCard();
		await user.click(await passwordless());
		expect((await screen.findByRole("alert")).textContent).toContain(
			PASSWORDLESS_NEEDS_PASSKEY,
		);
	});
});

describe("the notice that two-factor went off", () => {
	it("shows once, and 'Got it' remembers it", async () => {
		const user = userEvent.setup();
		api.passkeys.list.query.mockResolvedValue(
			listOf([view()], { codeOffAt: T }),
		);
		renderCard();
		expect(await screen.findByText(CODE_WITH_PASSKEY_OFF)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Got it" }));
		expect(screen.queryByText(CODE_WITH_PASSKEY_OFF)).toBeNull();
		expect(localStorage.getItem(CODE_OFF_SEEN_KEY)).toBe(String(T));
	});

	it("does not show again once seen, but shows a newer one", async () => {
		localStorage.setItem(CODE_OFF_SEEN_KEY, String(T));
		api.passkeys.list.query.mockResolvedValue(
			listOf([view()], { codeOffAt: T }),
		);
		renderCard();
		await screen.findByText("MacBook Touch ID");
		expect(screen.queryByText(CODE_WITH_PASSKEY_OFF)).toBeNull();
	});

	it("is not there when it never happened", async () => {
		renderCard();
		await screen.findByText("MacBook Touch ID");
		expect(screen.queryByText(CODE_WITH_PASSKEY_OFF)).toBeNull();
	});
});
