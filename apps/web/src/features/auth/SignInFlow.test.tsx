import {
	APPROVAL_TIMEOUT,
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
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_POLL_MS, SESSION_ENDED, SignInFlow } from "./SignInFlow";

const api = vi.hoisted(() => ({
	auth: {
		status: { query: vi.fn() },
		login: { mutate: vi.fn() },
		loginTotp: { mutate: vi.fn() },
		passkeyOptions: { mutate: vi.fn() },
		loginPasskey: { mutate: vi.fn() },
		approval: { mutate: vi.fn() },
		me: { query: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// The browser's WebAuthn: the prompt is the test's to answer.
const webauthn = vi.hoisted(() => ({
	supported: true,
	startAuthentication: vi.fn(),
}));
vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => webauthn.supported,
	startAuthentication: webauthn.startAuthentication,
	startRegistration: vi.fn(),
}));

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
	api.auth.status.query.mockResolvedValue(status());
});

afterEach(() => {
	vi.useRealTimers();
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
		async function toApproval(via: "button" | "cli") {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			api.auth.login.mutate.mockResolvedValue({
				kind: "approval",
				challenge: "ch",
				via,
				expiresAt: Date.now() + 120_000,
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
			expect(screen.getByTestId("approval-countdown").textContent).toBe("2:00");
			await act(() => vi.advanceTimersByTimeAsync(61_000));
			expect(screen.getByTestId("approval-countdown").textContent).toBe("0:59");
		});

		it("says only the CLI line when new devices need the CLI", async () => {
			await toApproval("cli");
			expect(screen.getByText(RUN_CLI)).toBeTruthy();
			expect(screen.queryByText(PRESS_BUTTON)).toBeNull();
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

		it("goes back to the password with the timeout sentence when the approval expired", async () => {
			await toApproval("button");
			api.auth.approval.mutate.mockResolvedValue("expired");
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(await screen.findByText(APPROVAL_TIMEOUT)).toBeTruthy();
			expect(screen.getByLabelText("Password")).toBeTruthy();
			await act(() => vi.advanceTimersByTimeAsync(3 * APPROVAL_POLL_MS));
			expect(api.auth.approval.mutate).toHaveBeenCalledTimes(1);
		});

		it("keeps asking when the server does not answer", async () => {
			await toApproval("button");
			api.auth.approval.mutate.mockRejectedValue(new Error("down"));
			await act(() => vi.advanceTimersByTimeAsync(2 * APPROVAL_POLL_MS));
			api.auth.approval.mutate.mockResolvedValue("expired");
			await act(() => vi.advanceTimersByTimeAsync(APPROVAL_POLL_MS));
			expect(await screen.findByText(APPROVAL_TIMEOUT)).toBeTruthy();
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
			expiresAt: Date.now() + 120_000,
		});
		api.auth.approval.mutate.mockResolvedValue("waiting");
		mount();
		await typePassword(userEvent.setup());
		await screen.findByTestId("approval-countdown");
		expect(
			screen.getByRole("img", { name: "The host, power button highlighted" }),
		).toBeTruthy();
		expect(screen.getByText("sudo neo device approve")).toBeTruthy();
		expect(screen.getByText("waiting for approval")).toBeTruthy();
		expect(screen.getByText("New")).toBeTruthy();
	});

	it("shows no power button where only the CLI approves", async () => {
		api.auth.login.mutate.mockResolvedValue({
			kind: "approval",
			challenge: "ch",
			via: "cli",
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
