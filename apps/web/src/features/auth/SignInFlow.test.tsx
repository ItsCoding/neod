import {
	BUTTON_QUIET,
	PASSKEY_CANCELLED,
	PASSKEY_FAILED,
	PASSKEY_NO_BROWSER_SUPPORT,
	PASSKEY_ONLY,
	PASSKEY_RECOVERY,
	PASSKEY_WRONG_ADDRESS,
	PASSWORDLESS_ON,
	PASSWORDLESS_RECOVERY,
	PRESS_BUTTON,
	RUN_CLI,
	SIGNIN_OFF,
} from "@neo/shared";
import {
	focusManager,
	onlineManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "@/lib/session";
import { LockScreen } from "./LockScreen";
import { forgetLogOut, LOGGED_OUT_KEY, logOut } from "./logout";
import { PASSKEY_ANSWER_MS, PASSKEY_TOO_LATE } from "./passkey";
import {
	APPROVAL_POLL_MS,
	BUTTON_OFF,
	SESSION_ENDED,
	SignInFlow,
	SLOW_STATUS_MS,
	STATUS_RETRY_MS,
} from "./SignInFlow";

const api = vi.hoisted(() => ({
	auth: {
		status: { query: vi.fn() },
		login: { mutate: vi.fn() },
		loginTotp: { mutate: vi.fn() },
		passkeyOptions: { mutate: vi.fn() },
		loginPasskey: { mutate: vi.fn() },
		approval: { mutate: vi.fn() },
		me: { query: vi.fn() },
		logout: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// The browser's WebAuthn: the prompt is the test's to answer.
const webauthn = vi.hoisted(() => ({
	supported: true,
	startAuthentication: vi.fn(),
	cancelCeremony: vi.fn(),
}));
vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => webauthn.supported,
	startAuthentication: webauthn.startAuthentication,
	startRegistration: vi.fn(),
	WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}));

// Whether the page is in front. Not in front unless a test says so: then neod asks for no passkey by itself.
const page = { focused: false, visibility: "visible" };
vi.spyOn(document, "hasFocus").mockImplementation(() => page.focused);
Object.defineProperty(document, "visibilityState", {
	configurable: true,
	get: () => page.visibility,
});

const lan = { allowed: true, newDevices: "button", idleMinutes: null };
const status = (over: Record<string, unknown> = {}) => ({
	needsSetup: false,
	network: "lan",
	signin: lan,
	totp: false,
	...over,
});

function mount(onSignedIn = vi.fn(), notice?: string) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<SignInFlow onSignedIn={onSignedIn} notice={notice} />
		</QueryClientProvider>,
	);
	return onSignedIn;
}

const unauthenticated = (message: string) =>
	new TRPCClientError(message, {
		result: {
			error: { message, code: -32001, data: { neoCode: "UNAUTHENTICATED" } },
		},
	} as never);

async function typePassword(user: ReturnType<typeof userEvent.setup>) {
	await user.type(await screen.findByLabelText("Password"), "pw");
	await user.click(screen.getByRole("button", { name: "Sign in" }));
}

beforeEach(() => {
	for (const call of Object.values(api.auth)) {
		for (const fn of Object.values(call))
			(fn as ReturnType<typeof vi.fn>).mockReset();
	}
	webauthn.supported = true;
	webauthn.startAuthentication.mockReset();
	webauthn.cancelCeremony.mockReset();
	page.focused = false;
	page.visibility = "visible";
	// No log out is remembered from the test before.
	forgetLogOut();
	localStorage.clear();
	setCsrfToken("signed-in");
	api.auth.status.query.mockResolvedValue(status());
});

afterEach(() => {
	vi.useRealTimers();
	focusManager.setFocused(undefined);
	onlineManager.setOnline(true);
});

describe("SignInFlow", () => {
	it("signs in with the password alone and hands over the csrf token", async () => {
		api.auth.login.mutate.mockResolvedValue({
			kind: "session",
			csrfToken: "tok",
		});
		const onSignedIn = mount();
		await typePassword(userEvent.setup());
		await waitFor(() =>
			expect(onSignedIn).toHaveBeenCalledWith({
				kind: "session",
				csrfToken: "tok",
			}),
		);
		expect(api.auth.login.mutate).toHaveBeenCalledWith({ password: "pw" });
	});

	it("asks for the code when the server says so, and signs in with it", async () => {
		api.auth.login.mutate.mockResolvedValue({ kind: "code", challenge: "c1" });
		api.auth.loginTotp.mutate.mockResolvedValue({
			kind: "session",
			csrfToken: "tok",
		});
		const onSignedIn = mount();
		const user = userEvent.setup();
		await typePassword(user);
		await user.type(await screen.findByLabelText("Code"), " 123456 ");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
		expect(api.auth.loginTotp.mutate).toHaveBeenCalledWith({
			challenge: "c1",
			code: "123456",
		});
	});

	it("goes back to the password with a sentence when the challenge is gone", async () => {
		api.auth.login.mutate.mockResolvedValue({ kind: "code", challenge: "c1" });
		api.auth.loginTotp.mutate.mockRejectedValue(unauthenticated("Bad sign-in"));
		mount();
		const user = userEvent.setup();
		await typePassword(user);
		await user.type(await screen.findByLabelText("Code"), "123456");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(
			await screen.findByText(
				"Your sign-in expired. Enter your password again.",
			),
		).toBeTruthy();
		// The password was let go of once the server took it: the form is empty, not holding it through the code step.
		expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
			"",
		);
	});

	it("keeps what was typed after a wrong password, so it can be corrected", async () => {
		api.auth.login.mutate.mockRejectedValue(new Error("Wrong password"));
		mount();
		await typePassword(userEvent.setup());
		expect(await screen.findByText("Wrong password")).toBeTruthy();
		expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
			"pw",
		);
	});

	it("keeps the code step and shows the server's sentence for a wrong code", async () => {
		api.auth.login.mutate.mockResolvedValue({ kind: "code", challenge: "c1" });
		api.auth.loginTotp.mutate.mockRejectedValue(new Error("Wrong code"));
		mount();
		const user = userEvent.setup();
		await typePassword(user);
		await user.type(await screen.findByLabelText("Code"), "000000");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(await screen.findByText("Wrong code")).toBeTruthy();
		expect(screen.getByLabelText("Code")).toBeTruthy();
	});

	it("shows the server's refusal as it is worded", async () => {
		api.auth.login.mutate.mockRejectedValue(
			new Error("This device is not known. Sign in on your LAN once."),
		);
		mount();
		await typePassword(userEvent.setup());
		expect(
			await screen.findByText(
				"This device is not known. Sign in on your LAN once.",
			),
		).toBeTruthy();
	});

	it("shows only the switched-off sentence when sign-in is off on this network", async () => {
		api.auth.status.query.mockResolvedValue(
			status({ network: "internet", signin: { ...lan, allowed: false } }),
		);
		mount();
		expect(await screen.findByText(SIGNIN_OFF("internet"))).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
	});

	it("shows a notice above the form", async () => {
		mount(vi.fn(), "Sign in again: you are on Tailscale now.");
		expect(
			await screen.findByText("Sign in again: you are on Tailscale now."),
		).toBeTruthy();
	});

	describe("the wait for the NUC to approve this device", () => {
		async function toApproval(via: "button" | "cli", devices = false) {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			api.auth.login.mutate.mockResolvedValue({
				kind: "approval",
				challenge: "ch",
				via,
				code: "k7m2qx",
				expiresAt: Date.now() + 120_000,
				devices,
			});
			api.auth.approval.mutate.mockResolvedValue("waiting");
			const onSignedIn = mount();
			await typePassword(
				userEvent.setup({ advanceTimers: vi.advanceTimersByTime }),
			);
			await screen.findByTestId("approval-countdown");
			return onSignedIn;
		}

		it("says to press the button first and the CLI second, with a countdown", async () => {
			await toApproval("button");
			expect(screen.getByText(PRESS_BUTTON)).toBeTruthy();
			expect(screen.getByText(RUN_CLI)).toBeTruthy();
			expect(screen.getByText(BUTTON_QUIET)).toBeTruthy();
			expect(screen.getByTestId("approval-countdown").textContent).toBe("2:00");
			await act(() => vi.advanceTimersByTimeAsync(61_000));
			expect(screen.getByTestId("approval-countdown").textContent).toBe("0:59");
		});

		it("says only the CLI line when new devices need the CLI", async () => {
			await toApproval("cli");
			expect(screen.getByText(RUN_CLI)).toBeTruthy();
			expect(screen.queryByText(PRESS_BUTTON)).toBeNull();
			expect(screen.queryByText(BUTTON_QUIET)).toBeNull();
		});

		it("the waiting page shows the code, in the command that approves it", async () => {
			await toApproval("cli");
			expect(screen.getByText("sudo neo device approve k7m2qx")).toBeTruthy();
		});

		it("asks every 2 s and signs in once the device is approved", async () => {
			const onSignedIn = await toApproval("button");
			expect(api.auth.approval.mutate).not.toHaveBeenCalled();
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(api.auth.approval.mutate).toHaveBeenCalledWith({
				challenge: "ch",
			});
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(api.auth.approval.mutate).toHaveBeenCalledTimes(2);
			expect(onSignedIn).not.toHaveBeenCalled();

			api.auth.approval.mutate.mockResolvedValue("approved");
			api.auth.me.query.mockResolvedValue({ csrfToken: "tok" });
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(onSignedIn).toHaveBeenCalledWith({ csrfToken: "tok" });
			// No more polls once it is done.
			await act(() => vi.advanceTimersByTimeAsync(3 * APPROVAL_POLL_MS));
			expect(api.auth.approval.mutate).toHaveBeenCalledTimes(3);
		});

		it.each([
			["expired", "The code ran out", "Sign in again"],
			["refused", "This browser was not approved", "Back to sign in"],
			["too-many", "Too many wrong codes", "Sign in again"],
		] as const)(
			"says it when the wait ends as %s, and leads back to the password",
			async (state, title, button) => {
				await toApproval("button");
				api.auth.approval.mutate.mockResolvedValue(state);
				await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
				expect(
					await screen.findByRole("heading", { name: title }),
				).toBeTruthy();
				expect(screen.queryByTestId("approval-countdown")).toBeNull();
				await act(() => vi.advanceTimersByTimeAsync(3 * APPROVAL_POLL_MS));
				expect(api.auth.approval.mutate).toHaveBeenCalledTimes(1);
				const back = screen.getByRole("button", { name: button });
				expect(document.activeElement).toBe(back);
				await userEvent
					.setup({ advanceTimers: vi.advanceTimersByTime })
					.click(back);
				expect(screen.getByLabelText("Password")).toBeTruthy();
				// it ended by itself: there is no place left to give up
				expect(api.auth.approval.mutate).toHaveBeenCalledTimes(1);
			},
		);

		it("shows the code large and says the same words, where the owner's devices can approve", async () => {
			await toApproval("button", true);
			expect(
				screen.getByRole("heading", { name: "Approve this browser" }),
			).toBeTruthy();
			expect(
				screen.getByText(
					"Open neod on a device you already use and type this code.",
				),
			).toBeTruthy();
			expect(
				screen.getByRole("img", { name: "Code k 7 m 2 q x" }),
			).toBeTruthy();
			expect(
				screen.getByText(
					"Or press the power button on the server, or run this there:",
				),
			).toBeTruthy();
			expect(screen.getByText("sudo neo device approve k7m2qx")).toBeTruthy();
			expect(screen.getByTestId("approval-countdown").textContent).toBe("2:00");
			// the word the popup on the other device uses
			expect(screen.getByText("Home network")).toBeTruthy();
			expect(screen.queryByText("LAN")).toBeNull();
		});

		it("names the command alone where the button does not approve", async () => {
			await toApproval("cli", true);
			expect(screen.getByText("Or run this on the server:")).toBeTruthy();
		});

		it.each([true, false])(
			"says the power button is off while more than one browser waits (devices: %s)",
			async (devices) => {
				await toApproval("button", devices);
				api.auth.approval.mutate.mockResolvedValue("waiting-several");
				await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
				expect(screen.getByText(new RegExp(`^${BUTTON_OFF}`))).toBeTruthy();
				expect(screen.queryByText(PRESS_BUTTON)).toBeNull();
				expect(screen.getByTestId("approval-countdown")).toBeTruthy();
			},
		);

		it("keeps asking when the server does not answer", async () => {
			await toApproval("button");
			api.auth.approval.mutate.mockRejectedValue(new Error("down"));
			await act(() => vi.advanceTimersByTimeAsync(2 * APPROVAL_POLL_MS));
			api.auth.approval.mutate.mockResolvedValue("expired");
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(
				await screen.findByRole("heading", { name: "The code ran out" }),
			).toBeTruthy();
		});

		it("gives its place up on Back", async () => {
			await toApproval("button");
			await userEvent
				.setup({ advanceTimers: vi.advanceTimersByTime })
				.click(screen.getByRole("button", { name: "Back" }));
			expect(api.auth.approval.mutate).toHaveBeenCalledWith({
				challenge: "ch",
				withdraw: true,
			});
		});

		it("gives its place up when the page is left", async () => {
			const sent = vi.fn(async () => new Response("{}"));
			vi.stubGlobal("fetch", sent);
			await toApproval("button");
			window.dispatchEvent(new Event("pagehide"));
			expect(sent).toHaveBeenCalledWith(
				"/trpc/auth.approval",
				expect.objectContaining({
					method: "POST",
					keepalive: true,
					body: JSON.stringify({ challenge: "ch", withdraw: true }),
				}),
			);
			vi.unstubAllGlobals();
		});

		it("an approval that arrives after Back still signs in: its cookies are set", async () => {
			const onSignedIn = await toApproval("button");
			let answer!: (state: string) => void;
			api.auth.approval.mutate.mockReturnValue(
				new Promise((resolve) => {
					answer = resolve;
				}),
			);
			api.auth.me.query.mockResolvedValue({ csrfToken: "tok" });
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			await userEvent
				.setup({ advanceTimers: vi.advanceTimersByTime })
				.click(screen.getByRole("button", { name: "Back" }));
			await act(async () => answer("approved"));
			await waitFor(() =>
				expect(onSignedIn).toHaveBeenCalledWith({ csrfToken: "tok" }),
			);
		});

		it("Back leaves the wait and stops asking", async () => {
			await toApproval("button");
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			await userEvent
				.setup({ advanceTimers: vi.advanceTimersByTime })
				.click(screen.getByRole("button", { name: "Back" }));
			expect(screen.getByLabelText("Password")).toBeTruthy();
			const calls = api.auth.approval.mutate.mock.calls.length;
			await act(() => vi.advanceTimersByTimeAsync(3 * APPROVAL_POLL_MS));
			expect(api.auth.approval.mutate.mock.calls.length).toBe(calls);
		});
	});
});

/** A status where a passkey works for `localhost` (the jsdom page's host). */
const passkeyStatus = (over: Record<string, unknown> = {}) =>
	status({
		passkeys: {
			rpId: "localhost",
			usable: true,
			passwordOff: false,
			passwordless: false,
			withCode: false,
			...over,
		},
	});
const OPTIONS = { challenge: "c".repeat(43), rpId: "localhost" };
const RESPONSE = { id: "cred", type: "public-key" };

describe("SignInFlow with a passkey", () => {
	beforeEach(() => {
		api.auth.passkeyOptions.mutate.mockResolvedValue(OPTIONS);
		webauthn.startAuthentication.mockResolvedValue(RESPONSE);
	});

	const button = () =>
		screen.findByRole("button", { name: "Sign in with passkey" });

	it("shows no button when no passkey works, when the browser has no WebAuthn, or when the address is not under the RP ID", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus({ usable: false }));
		mount();
		await screen.findByLabelText("Password");
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();
	});

	it("shows no button without browser support", async () => {
		webauthn.supported = false;
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		mount();
		await screen.findByLabelText("Password");
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();
	});

	it("shows no button when the page is not at or under the RP ID", async () => {
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ rpId: "example.test" }),
		);
		mount();
		await screen.findByLabelText("Password");
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();
	});

	it("the button signs in: the options, the prompt, the answer", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		api.auth.loginPasskey.mutate.mockResolvedValue({
			kind: "session",
			csrfToken: "tok",
		});
		const onSignedIn = mount();
		await userEvent.setup().click(await button());
		await waitFor(() =>
			expect(onSignedIn).toHaveBeenCalledWith({
				kind: "session",
				csrfToken: "tok",
			}),
		);
		expect(webauthn.startAuthentication).toHaveBeenCalledWith({
			optionsJSON: OPTIONS,
		});
		expect(api.auth.loginPasskey.mutate).toHaveBeenCalledWith({
			challenge: OPTIONS.challenge,
			response: RESPONSE,
		});
	});

	it("starts on the passkey where one works, and the switch leads to the password form and back", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		mount();
		const user = userEvent.setup();
		await button();
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(
			screen
				.getByRole("button", { name: "Passkey" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await user.click(screen.getByRole("button", { name: "Password" }));
		expect(await screen.findByLabelText("Password")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();
		await user.click(screen.getByRole("button", { name: "Passkey" }));
		expect(await button()).toBeTruthy();
	});

	it("the link under the passkey leads to the password form, and says code when two-step sign-in is on", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus({}));
		api.auth.status.query.mockResolvedValue({
			...passkeyStatus(),
			totp: true,
		});
		mount();
		const user = userEvent.setup();
		await button();
		expect(
			screen.getByRole("button", { name: "Password + code" }),
		).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Use password and code instead" }),
		);
		expect(await screen.findByLabelText("Password")).toBeTruthy();
	});

	it("leads to the code step, and the code (to loginTotp) finishes it", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus({ withCode: true }));
		api.auth.loginPasskey.mutate.mockResolvedValue({
			kind: "code",
			challenge: "pk-challenge",
		});
		api.auth.loginTotp.mutate.mockResolvedValue({
			kind: "session",
			csrfToken: "tok",
		});
		const onSignedIn = mount();
		const user = userEvent.setup();
		await user.click(await button());
		await user.type(await screen.findByLabelText("Code"), "123456");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
		expect(api.auth.loginTotp.mutate).toHaveBeenCalledWith({
			challenge: "pk-challenge",
			code: "123456",
		});
	});

	it("leads to the wait for the approval", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		api.auth.passkeyOptions.mutate.mockResolvedValue(OPTIONS);
		api.auth.loginPasskey.mutate.mockResolvedValue({
			kind: "approval",
			challenge: "ch",
			via: "cli",
			code: "k7m2qx",
			expiresAt: Date.now() + 120_000,
		});
		api.auth.approval.mutate.mockResolvedValue("waiting");
		mount();
		await userEvent.setup().click(await button());
		expect(await screen.findByText(RUN_CLI)).toBeTruthy();
		expect(screen.getByTestId("approval-countdown")).toBeTruthy();
	});

	it("a closed prompt says so, and the password stays one click away", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		webauthn.startAuthentication.mockRejectedValue(
			Object.assign(new Error("denied"), { name: "NotAllowedError" }),
		);
		mount();
		await userEvent.setup().click(await button());
		expect(await screen.findByText(PASSKEY_CANCELLED)).toBeTruthy();
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Password" }));
		expect(await screen.findByLabelText("Password")).toBeTruthy();
	});

	it("shows the server's sentence when the passkey did not work", async () => {
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		api.auth.loginPasskey.mutate.mockRejectedValue(
			unauthenticated(PASSKEY_FAILED),
		);
		mount();
		await userEvent.setup().click(await button());
		expect(await screen.findByText(PASSKEY_FAILED)).toBeTruthy();
	});

	it("Passkey only on this network: no password form, the button and the two lines", async () => {
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ passwordOff: true }),
		);
		mount();
		expect(await button()).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.getByText(PASSKEY_ONLY("lan"))).toBeTruthy();
		expect(screen.getByText(PASSKEY_RECOVERY)).toBeTruthy();
	});

	it("passwordless: no password form, the passwordless lines", async () => {
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ passwordOff: true, passwordless: true }),
		);
		mount();
		expect(await button()).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.getByText(PASSWORDLESS_ON)).toBeTruthy();
		expect(screen.getByText(PASSWORDLESS_RECOVERY)).toBeTruthy();
	});

	it("password off where the passkey cannot work: the reason takes the button's place", async () => {
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ passwordOff: true, rpId: "example.test" }),
		);
		mount();
		expect(await screen.findByText(PASSKEY_WRONG_ADDRESS)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();
		expect(screen.getByText(PASSKEY_RECOVERY)).toBeTruthy();
	});

	it("password off in a browser without WebAuthn says so", async () => {
		webauthn.supported = false;
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ passwordOff: true }),
		);
		mount();
		expect(await screen.findByText(PASSKEY_NO_BROWSER_SUPPORT)).toBeTruthy();
	});
});

describe("SignInFlow: the screen", () => {
	it("welcomes the owner, names the host and the network, and focuses the password", async () => {
		mount();
		expect(
			await screen.findByRole("heading", { name: "Welcome back" }),
		).toBeTruthy();
		expect(screen.getByText("Sign in to manage this host.")).toBeTruthy();
		expect(screen.getByText(location.hostname)).toBeTruthy();
		expect(await screen.findByText("LAN")).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByLabelText("Password"));
	});

	it("gives a password manager the account: a hidden user name and current-password", async () => {
		mount();
		const password = (await screen.findByLabelText(
			"Password",
		)) as HTMLInputElement;
		expect(password.autocomplete).toBe("current-password");
		const user = document.querySelector<HTMLInputElement>(
			'input[name="username"]',
		);
		expect(user?.autocomplete).toBe("username");
		expect(user?.getAttribute("aria-hidden")).toBe("true");
		expect(user?.tabIndex).toBe(-1);
	});

	it("reveals the password on request and hides it again", async () => {
		mount();
		const user = userEvent.setup();
		const field = (await screen.findByLabelText(
			"Password",
		)) as HTMLInputElement;
		expect(field.type).toBe("password");
		await user.click(screen.getByRole("button", { name: "Show password" }));
		expect(field.type).toBe("text");
		await user.click(screen.getByRole("button", { name: "Hide password" }));
		expect(field.type).toBe("password");
	});

	it("draws the code as six boxes, and a recovery code leaves them", async () => {
		api.auth.login.mutate.mockResolvedValue({ kind: "code", challenge: "c1" });
		mount();
		const user = userEvent.setup();
		await typePassword(user);
		const code = await screen.findByLabelText("Code");
		expect(document.activeElement).toBe(code);
		await user.type(code, "481");
		const cells = document.querySelectorAll(".auth-cell");
		expect(cells).toHaveLength(6);
		expect(Array.from(cells, (c) => c.textContent).join("")).toBe("481");
		await user.type(code, "-ab");
		expect(document.querySelectorAll(".auth-cell")).toHaveLength(0);
		expect((code as HTMLInputElement).value).toBe("481-ab");
	});

	it("over a desktop whose session ended it says so, with the server's reason", async () => {
		render(
			<QueryClientProvider
				client={
					new QueryClient({
						defaultOptions: { queries: { retry: false } },
					})
				}
			>
				<SignInFlow
					variant="signed-out"
					notice="Sign in again: you are on Tailscale now."
					onSignedIn={vi.fn()}
				/>
			</QueryClientProvider>,
		);
		expect(
			await screen.findByRole("heading", { name: "Signed out" }),
		).toBeTruthy();
		expect(screen.getByText(SESSION_ENDED)).toBeTruthy();
		expect(
			screen.getByText("Sign in again: you are on Tailscale now."),
		).toBeTruthy();
		expect(screen.getByText("Session")).toBeTruthy();
	});

	it("the power button is lit and the CLI line has its command only where the button is offered or the CLI is the way", async () => {
		api.auth.login.mutate.mockResolvedValue({
			kind: "approval",
			challenge: "ch",
			via: "button",
			code: "k7m2qx",
			expiresAt: Date.now() + 120_000,
		});
		api.auth.approval.mutate.mockResolvedValue("waiting");
		mount();
		await typePassword(userEvent.setup());
		await screen.findByTestId("approval-countdown");
		expect(
			screen.getByRole("img", { name: "The host, power button highlighted" }),
		).toBeTruthy();
		expect(screen.getByText("sudo neo device approve k7m2qx")).toBeTruthy();
		expect(screen.getByText("waiting for approval")).toBeTruthy();
		expect(screen.getByText("New")).toBeTruthy();
	});

	it("shows no power button where only the CLI approves", async () => {
		api.auth.login.mutate.mockResolvedValue({
			kind: "approval",
			challenge: "ch",
			via: "cli",
			code: "k7m2qx",
			expiresAt: Date.now() + 120_000,
		});
		api.auth.approval.mutate.mockResolvedValue("waiting");
		mount();
		await typePassword(userEvent.setup());
		await screen.findByTestId("approval-countdown");
		expect(screen.getByRole("img", { name: "The host, idle" })).toBeTruthy();
		expect(screen.queryByText(PRESS_BUTTON)).toBeNull();
	});
});

const FIELDS =
	'input[type="password"], input[name="username"], input[autocomplete~="current-password"], input[autocomplete~="username"]';

/** Whether a field a password manager would take was in the page at any moment since this call. */
function watchFields() {
	let seen = document.querySelector(FIELDS) !== null;
	const look = (records: MutationRecord[]) => {
		for (const record of records)
			for (const node of record.addedNodes)
				if (node instanceof Element)
					seen ||= node.matches(FIELDS) || node.querySelector(FIELDS) !== null;
	};
	const observer = new MutationObserver(look);
	observer.observe(document.body, { childList: true, subtree: true });
	return () => {
		look(observer.takeRecords());
		observer.disconnect();
		return seen;
	};
}

/** A promise the test settles by hand. */
function later<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

const named = (name: string) => Object.assign(new Error(name), { name });
const fieldInPage = () => document.querySelector(FIELDS);
const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));

describe("SignInFlow: no field before neod knows that a password can be used", () => {
	it("shows the frame and no field while the answer is on its way", async () => {
		api.auth.status.query.mockReturnValue(new Promise(() => {}));
		mount();
		expect(screen.getByRole("heading", { name: "Welcome back" })).toBeTruthy();
		await settle();
		expect(fieldInPage()).toBeNull();
		expect(screen.queryByRole("button", { name: "Use password" })).toBeNull();
	});

	it("never has a field in the page on the way to the passkey panel", async () => {
		const answer = later<unknown>();
		api.auth.status.query.mockReturnValue(answer.promise);
		const stop = watchFields();
		mount();
		await settle();
		await act(async () => answer.resolve(passkeyStatus()));
		await screen.findByRole("button", { name: "Sign in with passkey" });
		expect(stop()).toBe(false);
	});

	it("offers the password by a button when the answer takes long, and signs in with it", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		api.auth.status.query.mockReturnValue(new Promise(() => {}));
		api.auth.login.mutate.mockResolvedValue({
			kind: "session",
			csrfToken: "tok",
		});
		const onSignedIn = mount();
		await act(() => vi.advanceTimersByTimeAsync(SLOW_STATUS_MS + 100));
		expect(fieldInPage()).toBeNull();
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		await user.click(screen.getByRole("button", { name: "Use password" }));
		await typePassword(user);
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
	});

	it("offers the password by a button at once when the answer failed", async () => {
		api.auth.status.query.mockRejectedValue(new Error("down"));
		mount();
		await userEvent
			.setup()
			.click(await screen.findByRole("button", { name: "Use password" }));
		expect(screen.getByLabelText("Password")).toBeTruthy();
	});

	it("keeps the chosen password form when the late answer says a passkey works, and asks for none", async () => {
		page.focused = true;
		const answer = later<unknown>();
		api.auth.status.query.mockReturnValue(answer.promise);
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mount();
		await act(() => vi.advanceTimersByTimeAsync(SLOW_STATUS_MS + 100));
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		await user.click(screen.getByRole("button", { name: "Use password" }));
		await user.type(screen.getByLabelText("Password"), "pw");
		await act(async () => answer.resolve(passkeyStatus()));
		expect(await screen.findByRole("button", { name: "Passkey" })).toBeTruthy();
		expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
			"pw",
		);
		expect(api.auth.passkeyOptions.mutate).not.toHaveBeenCalled();
	});

	it("takes the chosen password form away when the late answer says passkey only", async () => {
		const answer = later<unknown>();
		api.auth.status.query.mockReturnValue(answer.promise);
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mount();
		await act(() => vi.advanceTimersByTimeAsync(SLOW_STATUS_MS + 100));
		await userEvent
			.setup({ advanceTimers: vi.advanceTimersByTime })
			.click(screen.getByRole("button", { name: "Use password" }));
		await act(async () => answer.resolve(passkeyStatus({ passwordOff: true })));
		expect(await screen.findByText(PASSKEY_ONLY("lan"))).toBeTruthy();
		expect(fieldInPage()).toBeNull();
	});
});

describe("SignInFlow asks for the passkey by itself", () => {
	const session = { kind: "session", csrfToken: "tok" };
	const button = () =>
		screen.findByRole("button", { name: "Sign in with passkey" });
	const focus = () =>
		act(async () => {
			page.focused = true;
			window.dispatchEvent(new Event("focus"));
		});
	const visibility = (value: "visible" | "hidden") =>
		act(async () => {
			page.visibility = value;
			document.dispatchEvent(new Event("visibilitychange"));
		});

	beforeEach(() => {
		page.focused = true;
		api.auth.status.query.mockResolvedValue(passkeyStatus());
		api.auth.passkeyOptions.mutate.mockResolvedValue(OPTIONS);
		api.auth.loginPasskey.mutate.mockResolvedValue(session);
		api.auth.logout.mutate.mockResolvedValue({ ok: true });
		api.auth.me.query.mockResolvedValue(null);
		webauthn.startAuthentication.mockResolvedValue(RESPONSE);
	});

	const asked = async (times: number) => {
		await settle();
		expect(api.auth.passkeyOptions.mutate).toHaveBeenCalledTimes(times);
		expect(webauthn.startAuthentication).toHaveBeenCalledTimes(times);
	};

	it("once, without a click, and signs in", async () => {
		const onSignedIn = mount();
		await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(session));
		await focus();
		await asked(1);
	});

	it("once also when React runs every effect twice", async () => {
		webauthn.startAuthentication.mockReturnValue(new Promise(() => {}));
		render(
			<StrictMode>
				<QueryClientProvider client={new QueryClient()}>
					<SignInFlow onSignedIn={vi.fn()} />
				</QueryClientProvider>
			</StrictMode>,
		);
		await button();
		await asked(1);
	});

	it("where a passkey is the only way in", async () => {
		api.auth.status.query.mockResolvedValue(
			passkeyStatus({ passwordOff: true }),
		);
		const onSignedIn = mount();
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
		await asked(1);
	});

	it("over the cover of a session that ended", async () => {
		const onSignedIn = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<SignInFlow variant="signed-out" onSignedIn={onSignedIn} />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
		await asked(1);
	});

	it("a closed or refused prompt leaves the page with its button and no error; a click shows errors again", async () => {
		webauthn.startAuthentication.mockRejectedValue(named("NotAllowedError"));
		mount();
		const again = await button();
		await asked(1);
		expect(screen.queryByRole("alert")).toBeNull();
		await focus();
		await asked(1);
		await userEvent.setup().click(again);
		expect(await screen.findByText(PASSKEY_CANCELLED)).toBeTruthy();
		await asked(2);
	});

	it("says nothing when the options could not be had", async () => {
		api.auth.passkeyOptions.mutate.mockRejectedValue(new Error("down"));
		mount();
		await button();
		await settle();
		expect(api.auth.passkeyOptions.mutate).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("shows the server's refusal of a passkey the owner did confirm", async () => {
		api.auth.loginPasskey.mutate.mockRejectedValue(
			unauthenticated(PASSKEY_FAILED),
		);
		mount();
		expect(await screen.findByText(PASSKEY_FAILED)).toBeTruthy();
	});

	it("waits for the focus, and asks only the first time it comes", async () => {
		page.focused = false;
		webauthn.startAuthentication.mockReturnValue(new Promise(() => {}));
		mount();
		await button();
		await asked(0);
		await focus();
		await asked(1);
		await focus();
		await visibility("visible");
		await asked(1);
	});

	it("never in a background tab", async () => {
		page.visibility = "hidden";
		mount();
		await button();
		await focus();
		await asked(0);
		await visibility("visible");
		await asked(1);
	});

	it("does not prompt when the page went to the background while the options were on their way", async () => {
		const options = later<unknown>();
		api.auth.passkeyOptions.mutate.mockReturnValueOnce(options.promise);
		webauthn.startAuthentication.mockReturnValue(new Promise(() => {}));
		mount();
		await button();
		await visibility("hidden");
		await act(async () => options.resolve(OPTIONS));
		await settle();
		expect(webauthn.startAuthentication).not.toHaveBeenCalled();
		await visibility("visible");
		await settle();
		expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1);
	});

	it("not after the owner chose the password, also not back on the passkey", async () => {
		page.focused = false;
		mount();
		const user = userEvent.setup();
		await button();
		await user.click(screen.getByRole("button", { name: "Password" }));
		await focus();
		await user.click(screen.getByRole("button", { name: "Passkey" }));
		await focus();
		await asked(0);
	});

	it("not right after a log out: it waits for the button", async () => {
		await logOut(new QueryClient());
		const onSignedIn = mount();
		const again = await button();
		await focus();
		await asked(0);
		await userEvent.setup().click(again);
		await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
	});

	it("not after the log out and a reload of that tab", async () => {
		await logOut(new QueryClient());
		setCsrfToken("a fresh page knows nothing");
		// The reload starts a page after the log out: the note for the other tabs no longer counts there.
		localStorage.setItem(LOGGED_OUT_KEY, String(performance.timeOrigin - 1000));
		mount();
		await button();
		await asked(0);
	});

	it("not after a log out in another tab while this page was open", async () => {
		await logOut(new QueryClient());
		setCsrfToken("this tab did not log out");
		sessionStorage.clear();
		mount();
		await button();
		await asked(0);
	});

	it("again in a page opened later than a log out in another tab", async () => {
		localStorage.setItem(LOGGED_OUT_KEY, String(performance.timeOrigin - 1000));
		mount();
		await asked(1);
	});

	it("the button ends the open prompt and opens one of its own; the first answer comes too late", async () => {
		const first = later<unknown>();
		const second = later<unknown>();
		webauthn.startAuthentication
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		mount();
		const again = await button();
		await asked(1);
		expect(again.hasAttribute("disabled")).toBe(false);
		await userEvent.setup().click(again);
		expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(1);
		await asked(2);
		await act(async () => first.resolve(RESPONSE));
		await settle();
		expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it.each([
		["a late yes", (p: ReturnType<typeof later>) => p.resolve(RESPONSE)],
		[
			"a late abort",
			(p: ReturnType<typeof later>) => p.reject(named("AbortError")),
		],
	])(
		"choosing the password ends the prompt: %s does nothing",
		async (_, end) => {
			const prompt = later<unknown>();
			webauthn.startAuthentication
				.mockReturnValueOnce(new Promise(() => {}))
				.mockReturnValueOnce(prompt.promise);
			const onSignedIn = mount();
			const user = userEvent.setup();
			// The button's try: what goes wrong with it is said, unlike the automatic one's.
			const again = await button();
			await asked(1);
			await user.click(again);
			await asked(2);
			await user.click(
				screen.getByRole("button", { name: "Use password instead" }),
			);
			expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(2);
			await act(async () => end(prompt));
			await settle();
			expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
			expect(onSignedIn).not.toHaveBeenCalled();
			await user.click(screen.getByRole("button", { name: "Passkey" }));
			expect(await button()).toBeTruthy();
			expect(screen.queryByRole("alert")).toBeNull();
		},
	);

	it("a session neod gave after the password was chosen is taken: its cookie is set", async () => {
		const verdict = later<unknown>();
		api.auth.loginPasskey.mutate.mockReturnValue(verdict.promise);
		const onSignedIn = mount();
		await button();
		await asked(1);
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Use password instead" }));
		await act(async () => verdict.resolve(session));
		await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(session));
	});

	it("a code step that comes after the password was chosen is not taken", async () => {
		const verdict = later<unknown>();
		api.auth.loginPasskey.mutate.mockReturnValue(verdict.promise);
		const onSignedIn = mount();
		await button();
		await asked(1);
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Use password instead" }));
		await act(async () => verdict.resolve({ kind: "code", challenge: "c1" }));
		await settle();
		expect(screen.queryByLabelText("Code")).toBeNull();
		expect(screen.getByLabelText("Password")).toBeTruthy();
		expect(onSignedIn).not.toHaveBeenCalled();
	});

	it("a session that is there when the page comes to the front (another tab): signed in with it, no prompt", async () => {
		page.focused = false;
		const onSignedIn = mount();
		await button();
		api.auth.me.query.mockResolvedValue({ csrfToken: "other-tab" });
		await focus();
		await waitFor(() =>
			expect(onSignedIn).toHaveBeenCalledWith({
				kind: "session",
				csrfToken: "other-tab",
			}),
		);
		await asked(0);
	});

	it.each([
		["code", { kind: "code", challenge: "c1" }],
		[
			"approval",
			{
				kind: "approval",
				challenge: "ch",
				via: "cli",
				code: "k7m2qx",
				expiresAt: 4e12,
			},
		],
	])("not again after Back from the %s step", async (_, next) => {
		api.auth.loginPasskey.mutate.mockResolvedValue(next);
		api.auth.approval.mutate.mockResolvedValue("waiting");
		mount();
		await userEvent
			.setup()
			.click(await screen.findByRole("button", { name: "Back" }));
		await button();
		await focus();
		await asked(1);
	});

	it("not where sign-in is off for this network, whatever passkey would work", async () => {
		api.auth.status.query.mockResolvedValue({
			...passkeyStatus(),
			signin: { ...lan, allowed: false },
		});
		mount();
		await screen.findByText(SIGNIN_OFF("lan"));
		await focus();
		await asked(0);
	});

	it("the error of a try does not come back with the passkey panel", async () => {
		webauthn.startAuthentication.mockRejectedValue(named("NotAllowedError"));
		mount();
		const user = userEvent.setup();
		const again = await button();
		await asked(1);
		await user.click(again);
		expect(await screen.findByText(PASSKEY_CANCELLED)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Password" }));
		await user.click(screen.getByRole("button", { name: "Passkey" }));
		expect(await button()).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it.each([
		["by itself", false],
		["from the button", true],
	])(
		"a yes that comes too late (%s): nothing is sent, and the page says why",
		async (_, byButton) => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			page.focused = !byButton;
			const prompt = later<unknown>();
			webauthn.startAuthentication.mockReturnValue(prompt.promise);
			const onSignedIn = mount();
			const again = await button();
			if (byButton)
				await userEvent
					.setup({ advanceTimers: vi.advanceTimersByTime })
					.click(again);
			await asked(1);
			// The computer slept: no timer ran.
			vi.setSystemTime(Date.now() + PASSKEY_ANSWER_MS);
			await act(async () => prompt.resolve(RESPONSE));
			expect((await screen.findByRole("alert")).textContent).toBe(
				PASSKEY_TOO_LATE,
			);
			expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
			expect(onSignedIn).not.toHaveBeenCalled();
		},
	);

	it("closes a prompt that is open too long: its own without a word, the button's with the sentence", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		webauthn.startAuthentication.mockImplementation(
			() =>
				new Promise((_, reject) =>
					webauthn.cancelCeremony.mockImplementation(() =>
						reject(named("AbortError")),
					),
				),
		);
		mount();
		const again = await button();
		await asked(1);
		await act(() => vi.advanceTimersByTimeAsync(PASSKEY_ANSWER_MS));
		expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("alert")).toBeNull();
		await userEvent
			.setup({ advanceTimers: vi.advanceTimersByTime })
			.click(again);
		await asked(2);
		await act(() => vi.advanceTimersByTimeAsync(PASSKEY_ANSWER_MS));
		expect(await screen.findByText(PASSKEY_CANCELLED)).toBeTruthy();
		expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
	});

	it.each([
		[
			"on the page",
			() => <SignInFlow onSignedIn={vi.fn()} />,
			() => document.body,
		],
		[
			"over the cover",
			() => <LockScreen onSignedIn={vi.fn()} />,
			() => screen.getByRole("dialog", { name: "Signed out" }),
		],
	])(
		"a closed automatic prompt leaves the focus on the passkey button (%s)",
		async (_, view, held) => {
			const prompt = later<unknown>();
			webauthn.startAuthentication.mockReturnValueOnce(prompt.promise);
			render(
				<QueryClientProvider client={new QueryClient()}>
					{view()}
				</QueryClientProvider>,
			);
			const again = await button();
			await asked(1);
			// Where `useCoverGuards` leaves the focus over a desktop, and where a page has it.
			if (held() !== document.body) (held() as HTMLElement).focus();
			expect(document.activeElement).toBe(held());
			await act(async () => prompt.reject(named("NotAllowedError")));
			await waitFor(() => expect(document.activeElement).toBe(again));
		},
	);

	it("a closed automatic prompt does not take the focus from another control", async () => {
		const prompt = later<unknown>();
		webauthn.startAuthentication.mockReturnValueOnce(prompt.promise);
		mount();
		await button();
		await asked(1);
		const other = screen.getByRole("button", { name: "Password" });
		other.focus();
		await act(async () => prompt.reject(named("NotAllowedError")));
		await settle();
		expect(document.activeElement).toBe(other);
	});

	it("the page going away ends the prompt", async () => {
		const prompt = later<unknown>();
		webauthn.startAuthentication.mockReturnValueOnce(prompt.promise);
		const view = render(
			<QueryClientProvider client={new QueryClient()}>
				<SignInFlow onSignedIn={vi.fn()} />
			</QueryClientProvider>,
		);
		await button();
		await asked(1);
		view.unmount();
		expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(1);
		await act(async () => prompt.resolve(RESPONSE));
		await settle();
		expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
	});

	it("a page that goes before it had the focus asks for nothing", async () => {
		page.focused = false;
		const view = render(
			<QueryClientProvider client={new QueryClient()}>
				<SignInFlow onSignedIn={vi.fn()} />
			</QueryClientProvider>,
		);
		await button();
		view.unmount();
		await focus();
		await asked(0);
	});
});

describe("SignInFlow: the answer of `auth.status`", () => {
	const button = () =>
		screen.findByRole("button", { name: "Sign in with passkey" });
	const noButton = () =>
		expect(
			screen.queryByRole("button", { name: "Sign in with passkey" }),
		).toBeNull();

	beforeEach(() => {
		api.auth.passkeyOptions.mutate.mockReturnValue(new Promise(() => {}));
		api.auth.status.query.mockResolvedValue(passkeyStatus());
	});

	/** As the app's client: the library retries, and holds its retries while the page is not in focus. */
	function mountCovered(cached?: unknown) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: 2 } },
		});
		if (cached)
			client.setQueryData(["auth", "status"], cached, {
				updatedAt: Date.now() - 60_000,
			});
		render(
			<QueryClientProvider client={client}>
				<SignInFlow variant="signed-out" onSignedIn={vi.fn()} />
			</QueryClientProvider>,
		);
	}

	const askedAgain = async () => {
		await act(() => vi.advanceTimersByTimeAsync(STATUS_RETRY_MS + 100));
		expect(await button()).toBeTruthy();
		expect(api.auth.status.query).toHaveBeenCalledTimes(2);
		// With an answer of its own the screen stops asking.
		await act(() => vi.advanceTimersByTimeAsync(3 * STATUS_RETRY_MS));
		expect(api.auth.status.query).toHaveBeenCalledTimes(2);
	};

	it("covered: a first read that failed is asked again, so the passkey is there without a reload", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		focusManager.setFocused(false);
		api.auth.status.query.mockRejectedValueOnce(new Error("down"));
		mountCovered();
		await settle();
		noButton();
		await askedAgain();
	});

	it("covered and, as the browser says, offline: asked all the same", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		focusManager.setFocused(false);
		onlineManager.setOnline(false);
		api.auth.status.query.mockRejectedValueOnce(new Error("down"));
		mountCovered();
		await settle();
		noButton();
		await askedAgain();
	});

	it("a cached answer does not count, also when the screen's own read failed; it is asked again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		focusManager.setFocused(false);
		page.focused = true;
		api.auth.status.query.mockRejectedValueOnce(new Error("down"));
		mountCovered(passkeyStatus({ passwordOff: true }));
		expect(
			await screen.findByRole("button", { name: "Use password" }),
		).toBeTruthy();
		noButton();
		expect(screen.queryByText(PASSKEY_ONLY("lan"))).toBeNull();
		expect(api.auth.passkeyOptions.mutate).not.toHaveBeenCalled();
		await askedAgain();
	});

	it("one status element is there from the first moment, and says what changes", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const answer = later<unknown>();
		api.auth.status.query.mockReturnValue(answer.promise);
		mount();
		const said = screen.getByRole("status");
		expect(said.textContent).toBe("");
		await act(() => vi.advanceTimersByTimeAsync(SLOW_STATUS_MS + 100));
		expect(said.textContent).toBe("neod has not answered yet.");
		await act(async () => answer.resolve(passkeyStatus()));
		await button();
		expect(said.isConnected).toBe(true);
		expect(said.textContent).toBe("The passkey sign-in is ready.");
	});
});
