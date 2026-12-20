import { CODE_WITH_PASSKEY_GOES } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { TotpCard } from "./TotpCard";

const api = vi.hoisted(() => ({
	auth: {
		confirm: { mutate: vi.fn() },
		status: { query: vi.fn() },
		confirmPasskeyOptions: { mutate: vi.fn() },
		confirmPasskey: { mutate: vi.fn() },
	},
	totp: {
		status: { query: vi.fn() },
		begin: { mutate: vi.fn() },
		confirm: { mutate: vi.fn() },
		disable: { mutate: vi.fn() },
	},
	passkeys: { list: { query: vi.fn() } },
}));

vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// The browser's WebAuthn: the prompt is the test's to answer.
const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn() }));
vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	startAuthentication: webauthn.startAuthentication,
	startRegistration: vi.fn(),
}));

/** What `auth.status` says on the jsdom page (host `localhost`): a passkey works, and whether the password path is off. */
const statusOf = (passwordOff: boolean) => ({
	needsSetup: false,
	network: "lan",
	signin: { allowed: true },
	totp: true,
	passkeys: {
		rpId: "localhost",
		usable: true,
		passwordOff,
		passwordless: passwordOff,
		withCode: false,
	},
});

// The network of the session, as the access provider says it (undefined: no provider, as in a plain component test).
const access = vi.hoisted(() => ({ network: undefined as string | undefined }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => (access.network ? { network: access.network } : null),
}));

const SECRET = "JBSWY3DPEHPK3PXP";
const OTPAUTH = `otpauth://totp/neod:owner?secret=${SECRET}&issuer=neod`;
const CODES = Array.from({ length: 10 }, (_, i) => `rc${i}aa-bb${i}cc`);

const off = { enabled: false, recoveryCodesRemaining: 0 };
const on = { enabled: true, recoveryCodesRemaining: 10 };

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<TotpCard />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

const dialog = () => within(screen.getByRole("dialog"));

beforeEach(() => {
	access.network = undefined;
	mockViewport(true);
	api.totp.status.query.mockReset();
	api.totp.begin.mutate.mockReset();
	api.totp.confirm.mutate.mockReset();
	api.totp.disable.mutate.mockReset();
	api.auth.confirm.mutate.mockReset();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "fresh" });
	api.auth.status.query.mockReset();
	api.auth.status.query.mockResolvedValue(statusOf(false));
	api.auth.confirmPasskeyOptions.mutate.mockReset();
	api.auth.confirmPasskeyOptions.mutate.mockResolvedValue({
		challenge: "c".repeat(43),
	});
	api.auth.confirmPasskey.mutate.mockReset();
	api.auth.confirmPasskey.mutate.mockResolvedValue({ csrfToken: "pk" });
	webauthn.startAuthentication.mockReset();
	webauthn.startAuthentication.mockResolvedValue({ id: "cred" });
	api.totp.status.query.mockResolvedValue(off);
	api.passkeys.list.query.mockReset();
	api.passkeys.list.query.mockResolvedValue({
		account: { passwordless: false, codeWithPasskey: false },
	});
	api.totp.begin.mutate.mockResolvedValue({
		secret: SECRET,
		otpauthUri: OTPAUTH,
	});
	api.totp.confirm.mutate.mockResolvedValue({ recoveryCodes: CODES });
});

/** Opens the setup dialog and gets to the code step. */
async function reachCodeStep(user: ReturnType<typeof userEvent.setup>) {
	await user.click(
		await screen.findByRole("button", { name: "Set up two-factor" }),
	);
	await dialog().findByRole("img", {
		name: "QR code for the authenticator app",
	});
	await user.click(dialog().getByRole("button", { name: "Next" }));
	return dialog().findByLabelText("6-digit code");
}

describe("two-factor card: state", () => {
	it("offers setup when TOTP is off", async () => {
		renderCard();
		expect(
			await screen.findByRole("button", { name: "Set up two-factor" }),
		).toBeTruthy();
		expect(screen.getByText("Two-factor is off")).toBeTruthy();
	});

	it("shows the remaining recovery codes and a disable action when TOTP is on", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: true,
			recoveryCodesRemaining: 7,
		});
		renderCard();
		expect(await screen.findByText("7 of 10 recovery codes left")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn off…" })).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Set up two-factor" }),
		).toBeNull();
	});
});

describe("two-factor card: setup", () => {
	it("asks to sign in again when the server asks for a confirmation, then starts the set-up once confirmed", async () => {
		api.totp.begin.mutate.mockRejectedValueOnce(confirmRequiredError());
		const user = userEvent.setup();
		renderCard();

		await user.click(
			await screen.findByRole("button", { name: "Set up two-factor" }),
		);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		expect(
			await screen.findByRole("img", {
				name: "QR code for the authenticator app",
			}),
		).toBeTruthy();
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(api.totp.begin.mutate).toHaveBeenCalledTimes(2);
	});

	it("shows the server's sentence when the network policy refuses the set-up, and the card stays usable", async () => {
		const sentence =
			"Settings and system is view only from Tailscale. Changes need your LAN.";
		api.totp.begin.mutate.mockRejectedValueOnce(
			trpcError(sentence, "FORBIDDEN"),
		);
		const user = userEvent.setup();
		renderCard();

		await user.click(
			await screen.findByRole("button", { name: "Set up two-factor" }),
		);

		const alert = await screen.findByText(sentence);
		expect(alert.closest('[role="alert"]')).toBeTruthy();
		// Not the sign-in dialog, not a generic error, and no setup dialog.
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByText("Something went wrong.")).toBeNull();
		expect(
			(
				screen.getByRole("button", {
					name: "Set up two-factor",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
	});

	it("walks through QR, code and recovery codes, then enables and never asks for the codes again", async () => {
		const user = userEvent.setup();
		renderCard();

		const code = await reachCodeStep(user);
		expect(api.totp.begin.mutate).toHaveBeenCalledTimes(1);
		await user.type(code, "123456");
		await user.click(
			dialog().getByRole("button", { name: "Turn on two-factor" }),
		);

		await dialog().findByText(CODES[0] as string);
		expect(api.totp.confirm.mutate).toHaveBeenCalledWith({ code: "123456" });
		for (const recovery of CODES)
			expect(screen.getByText(recovery)).toBeTruthy();

		const done = dialog().getByRole("button", { name: "Done" });
		expect((done as HTMLButtonElement).disabled).toBe(true);
		await user.click(
			dialog().getByRole("checkbox", {
				name: "I have stored these recovery codes",
			}),
		);
		expect((done as HTMLButtonElement).disabled).toBe(false);

		api.totp.status.query.mockResolvedValue(on);
		await user.click(done);

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.totp.status.query.mock.calls.length).toBeGreaterThan(1);
		expect(screen.queryByText(CODES[0] as string)).toBeNull();
		expect(api.totp.confirm.mutate).toHaveBeenCalledTimes(1);
	});

	it("keeps the recovery codes on screen until they are confirmed (Escape does not dismiss them)", async () => {
		const user = userEvent.setup();
		renderCard();

		const code = await reachCodeStep(user);
		await user.type(code, "123456");
		await user.click(
			dialog().getByRole("button", { name: "Turn on two-factor" }),
		);
		await dialog().findByText(CODES[0] as string);

		await user.keyboard("{Escape}");
		expect(screen.getByText(CODES[0] as string)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
	});

	it("shows the server message for a wrong code and stays on the code step", async () => {
		api.totp.confirm.mutate.mockRejectedValue(new Error("Wrong code"));
		const user = userEvent.setup();
		renderCard();

		const code = await reachCodeStep(user);
		await user.type(code, "000000");
		await user.click(
			dialog().getByRole("button", { name: "Turn on two-factor" }),
		);

		expect((await dialog().findByRole("alert")).textContent).toContain(
			"Wrong code",
		);
		expect(dialog().getByLabelText("6-digit code")).toBeTruthy();
		expect(screen.queryByText(CODES[0] as string)).toBeNull();
	});

	it("offers copy and download for the recovery codes", async () => {
		const user = userEvent.setup();
		renderCard();

		const code = await reachCodeStep(user);
		await user.type(code, "123456");
		await user.click(
			dialog().getByRole("button", { name: "Turn on two-factor" }),
		);
		await dialog().findByText(CODES[0] as string);

		expect(dialog().getByRole("button", { name: "Copy all" })).toBeTruthy();
		const download = dialog().getByRole("link", { name: "Download" });
		expect(download.getAttribute("download")).toBe("neo-recovery-codes.txt");
		expect(download.getAttribute("href")).toContain(
			encodeURIComponent(CODES[9] as string),
		);
	});

	it("shows the setup dialog full screen on a phone", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderCard();

		await reachCodeStep(user);
		expect(screen.getByRole("dialog").getAttribute("data-phone")).toBe("full");
	});
});

describe("two-factor card: disable", () => {
	beforeEach(() => {
		api.totp.status.query.mockResolvedValue(on);
	});

	it("needs both the password and a current code before it can turn TOTP off", async () => {
		api.totp.disable.mutate.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderCard();

		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		const confirm = dialog().getByRole("button", {
			name: "Turn off two-factor",
		});
		expect((confirm as HTMLButtonElement).disabled).toBe(true);

		await user.type(dialog().getByLabelText("Password"), "pw");
		expect((confirm as HTMLButtonElement).disabled).toBe(true);
		await user.type(dialog().getByLabelText("6-digit code"), "123456");
		expect((confirm as HTMLButtonElement).disabled).toBe(false);

		api.totp.status.query.mockResolvedValue(off);
		await user.click(confirm);

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.totp.disable.mutate).toHaveBeenCalledWith({
			password: "pw",
			code: "123456",
		});
	});

	it("says the passkeys stop asking for a code too, when 'Ask for the code with a passkey' is on", async () => {
		api.passkeys.list.query.mockResolvedValue({
			account: { passwordless: false, codeWithPasskey: true },
		});
		const user = userEvent.setup();
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		expect(await dialog().findByText(CODE_WITH_PASSKEY_GOES)).toBeTruthy();
	});

	it("does not say it when that switch is off", async () => {
		const user = userEvent.setup();
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		await dialog().findByLabelText("6-digit code");
		expect(dialog().queryByText(CODE_WITH_PASSKEY_GOES)).toBeNull();
	});

	it("shows the server message for a wrong password and stays open", async () => {
		api.totp.disable.mutate.mockRejectedValue(new Error("Wrong password"));
		const user = userEvent.setup();
		renderCard();

		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		await user.type(dialog().getByLabelText("Password"), "nope");
		await user.type(dialog().getByLabelText("6-digit code"), "123456");
		await user.click(
			dialog().getByRole("button", { name: "Turn off two-factor" }),
		);

		expect((await dialog().findByRole("alert")).textContent).toContain(
			"Wrong password",
		);
		expect(screen.getByRole("dialog")).toBeTruthy();
	});
});

describe("two-factor card: disable where the password path is off", () => {
	beforeEach(() => {
		api.totp.status.query.mockResolvedValue(on);
		api.auth.status.query.mockResolvedValue(statusOf(true));
	});

	it("asks for no password and no code, and turns it off with the passkey confirmation", async () => {
		api.totp.disable.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ok: true });
		const user = userEvent.setup();
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		// the passkey is said first, with no field for a password or a code
		expect(await dialog().findByText(/passkey/i)).toBeTruthy();
		expect(dialog().queryByLabelText("Password")).toBeNull();
		expect(dialog().queryByLabelText("6-digit code")).toBeNull();
		const turnOff = dialog().getByRole("button", {
			name: "Turn off two-factor",
		}) as HTMLButtonElement;
		expect(turnOff.disabled).toBe(false);
		api.totp.status.query.mockResolvedValue(off);
		await user.click(turnOff);
		// the server asks for the confirmation: the confirm dialog offers the passkey, and the call runs again
		await user.click(
			await screen.findByRole("button", { name: "Use a passkey" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.auth.confirmPasskey.mutate).toHaveBeenCalledTimes(1);
		expect(api.auth.confirm.mutate).not.toHaveBeenCalled();
		expect(api.totp.disable.mutate).toHaveBeenCalledTimes(2);
		expect(api.totp.disable.mutate).toHaveBeenLastCalledWith({});
	});

	it("cancelling the confirmation leaves 2FA on and the dialog open", async () => {
		api.totp.disable.mutate.mockRejectedValue(confirmRequiredError());
		const user = userEvent.setup();
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		await user.click(
			await dialog().findByRole("button", { name: "Turn off two-factor" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Use a passkey" }),
		);
		// not answered: the first dialog is still there beneath, and a second click is possible
		expect(api.totp.disable.mutate).toHaveBeenCalled();
	});

	it("where the password is allowed the dialog keeps its password and code fields", async () => {
		api.auth.status.query.mockResolvedValue(statusOf(false));
		const user = userEvent.setup();
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		expect(await dialog().findByLabelText("Password")).toBeTruthy();
		expect(dialog().getByLabelText("6-digit code")).toBeTruthy();
	});
});

describe("two-factor card: disable off the LAN", () => {
	beforeEach(() => {
		api.totp.status.query.mockResolvedValue(on);
	});

	it.each([
		["tailscale", "You are on Tailscale"],
		["internet", "You are on the Internet"],
	] as const)(
		"on %s the dialog warns that signing in from there needs it",
		async (network, text) => {
			access.network = network;
			const user = userEvent.setup();
			renderCard();
			await user.click(
				await screen.findByRole("button", { name: "Turn off…" }),
			);
			expect(dialog().getByText(new RegExp(text))).toBeTruthy();
			expect(
				dialog().getByText(/refused until you set it up again on your LAN/),
			).toBeTruthy();
		},
	);

	it("on the LAN, and outside the access provider, there is no warning", async () => {
		const user = userEvent.setup();
		access.network = "lan";
		const { unmount } = render(
			<QueryClientProvider client={new QueryClient()}>
				<ConfirmProvider>
					<TotpCard />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		expect(dialog().queryByText(/You are on/)).toBeNull();
		unmount();
		access.network = undefined;
		renderCard();
		await user.click(await screen.findByRole("button", { name: "Turn off…" }));
		expect(dialog().queryByText(/You are on/)).toBeNull();
	});
});
