import { CONFIRM_MESSAGE, PASSKEY_WRONG_ADDRESS } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getCsrfToken, setCsrfToken } from "@/lib/session";
import { confirmRequiredError } from "@/test/errors";
import {
	ConfirmCancelledError,
	ConfirmProvider,
	useConfirm,
	useRetryAfterConfirm,
} from "./ConfirmDialog";

const api = vi.hoisted(() => ({
	auth: {
		confirm: { mutate: vi.fn() },
		status: { query: vi.fn() },
		confirmPasskeyOptions: { mutate: vi.fn() },
		confirmPasskey: { mutate: vi.fn() },
	},
	totp: { status: { query: vi.fn() } },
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

/** What `auth.status` says on the jsdom page (host `localhost`): a passkey works, or not, and what is off. */
const statusOf = (passkeys: Record<string, unknown> | undefined) => ({
	needsSetup: false,
	network: "lan",
	signin: { allowed: true },
	totp: false,
	...(passkeys && {
		passkeys: {
			rpId: "localhost",
			usable: true,
			passwordOff: false,
			passwordless: false,
			withCode: false,
			...passkeys,
		},
	}),
});

/** A page that asks for a confirmation and shows how the promise settled. */
function Probe() {
	const { requestConfirm } = useConfirm();
	const [outcome, setOutcome] = useState("idle");
	return (
		<>
			<button
				type="button"
				onClick={() => {
					setOutcome("asking");
					requestConfirm().then(
						() => setOutcome("resolved"),
						(cause: unknown) =>
							setOutcome(
								cause instanceof ConfirmCancelledError ? "cancelled" : "failed",
							),
					);
				}}
			>
				Ask for confirm
			</button>
			<p data-testid="outcome">{outcome}</p>
		</>
	);
}

/** A second caller that asks while the dialog of the first is open. */
function Second() {
	const { requestConfirm } = useConfirm();
	const [state, setState] = useState("idle");
	return (
		<>
			<button
				type="button"
				onClick={() => {
					requestConfirm().then(
						() => setState("resolved"),
						() => setState("failed"),
					);
				}}
			>
				Open
			</button>
			<p data-testid="state">{state}</p>
		</>
	);
}

function renderProbe() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<Probe />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

const outcome = () => screen.getByTestId("outcome").textContent;

beforeEach(() => {
	api.auth.confirm.mutate.mockReset();
	api.auth.status.query.mockReset();
	api.auth.status.query.mockResolvedValue(statusOf(undefined));
	api.auth.confirmPasskeyOptions.mutate.mockReset();
	api.auth.confirmPasskeyOptions.mutate.mockResolvedValue({
		challenge: "c".repeat(43),
	});
	api.auth.confirmPasskey.mutate.mockReset();
	webauthn.supported = true;
	webauthn.startAuthentication.mockReset();
	webauthn.startAuthentication.mockResolvedValue({ id: "cred" });
	api.totp.status.query.mockReset();
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	setCsrfToken("old");
});

describe("confirm dialog", () => {
	it("asks for the password only when TOTP is off, then resolves and keeps the new csrf token", async () => {
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		renderProbe();
		const user = userEvent.setup();

		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		expect(screen.queryByLabelText("Code")).toBeNull();
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() => expect(outcome()).toBe("resolved"));
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(getCsrfToken()).toBe("new");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("asks for the code too when TOTP is on", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: true,
			recoveryCodesRemaining: 10,
		});
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		renderProbe();
		const user = userEvent.setup();

		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.type(await screen.findByLabelText("Code"), "123456");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() => expect(outcome()).toBe("resolved"));
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({
			password: "pw",
			code: "123456",
		});
	});

	it("shows the server message for a wrong password and stays open", async () => {
		api.auth.confirm.mutate.mockRejectedValue(new Error("Wrong password"));
		renderProbe();
		const user = userEvent.setup();

		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await user.type(await screen.findByLabelText("Password"), "nope");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Wrong password");
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(outcome()).toBe("asking");
		expect(getCsrfToken()).toBe("old");
	});

	it("rejects with ConfirmCancelledError when cancelled", async () => {
		renderProbe();
		const user = userEvent.setup();

		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await user.click(await screen.findByRole("button", { name: "Cancel" }));

		await waitFor(() => expect(outcome()).toBe("cancelled"));
		expect(api.auth.confirm.mutate).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("treats Escape as a cancel", async () => {
		renderProbe();
		const user = userEvent.setup();

		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await screen.findByRole("dialog");
		await user.keyboard("{Escape}");

		await waitFor(() => expect(outcome()).toBe("cancelled"));
	});
});

describe("confirm dialog with two callers", () => {
	it("shares one dialog: a caller that asks while it is open finishes with the first", async () => {
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ConfirmProvider>
					<Second />
					<Probe />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await screen.findByRole("dialog");
		fireEvent.click(screen.getByText("Open"));
		expect(screen.getAllByRole("dialog")).toHaveLength(1);
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(screen.getByTestId("state").textContent).toBe("resolved"),
		);
		expect(api.auth.confirm.mutate).toHaveBeenCalledTimes(1);
	});
});

/** Asks for something that can go away while the password is asked. */
function Passing({ what, signal }: { what: string; signal: AbortSignal }) {
	const retry = useRetryAfterConfirm();
	const [outcome, setOutcome] = useState("idle");
	return (
		<>
			<button
				type="button"
				onClick={() => {
					retry(passing.run, { summary: [what], signal }).then(
						() => setOutcome("sent"),
						(cause: unknown) =>
							setOutcome(
								cause instanceof ConfirmCancelledError ? "cancelled" : "failed",
							),
					);
				}}
			>
				{what}
			</button>
			<p data-testid={what}>{outcome}</p>
		</>
	);
}
const passing = { run: vi.fn<() => Promise<string>>() };

describe("a caller that goes away while the password is asked", () => {
	const [one, two] = ["Restart box-2", "Create an API token"];
	function show() {
		const stop = new AbortController();
		passing.run.mockReset();
		passing.run.mockRejectedValue(confirmRequiredError());
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ConfirmProvider>
					<Passing what={one as string} signal={stop.signal} />
					<Passing what={two as string} signal={new AbortController().signal} />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		return { stop, user: userEvent.setup() };
	}
	const press = (what?: string) =>
		fireEvent.click(screen.getByText(what as string, { selector: "button" }));

	it("takes its prompt with it, and nothing is sent", async () => {
		const { stop } = show();
		press(one);
		await screen.findByRole("dialog");
		act(() => stop.abort());
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.getByTestId(one as string).textContent).toBe("cancelled");
		expect(passing.run).toHaveBeenCalledTimes(1);
		// gone already: no prompt opens for it
		press(one);
		await waitFor(() => expect(passing.run).toHaveBeenCalledTimes(2));
		await act(async () => {});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("leaves the prompt to another caller, without its own line", async () => {
		const { stop } = show();
		press(one);
		const dialog = await screen.findByRole("dialog");
		press(two);
		await waitFor(() => expect(dialog.textContent).toContain(two));
		act(() => stop.abort());
		await waitFor(() => expect(dialog.textContent).not.toContain(one));
		expect(dialog.textContent).toContain(two);
		expect(screen.getByTestId(one as string).textContent).toBe("cancelled");
		expect(screen.getByTestId(two as string).textContent).toBe("idle");
	});

	it("a password still on its way when it goes does not let the next prompt through", async () => {
		const { stop, user } = show();
		let answer: (session: { csrfToken: string }) => void = () => {};
		api.auth.confirm.mutate.mockImplementation(
			() => new Promise((resolve) => (answer = resolve)),
		);
		press(one);
		await user.type(await screen.findByLabelText("Password"), "pw{Enter}");
		await waitFor(() => expect(api.auth.confirm.mutate).toHaveBeenCalled());
		act(() => stop.abort());
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		press(two);
		await screen.findByRole("dialog");
		await act(async () => answer({ csrfToken: "new" }));
		expect(screen.getByRole("dialog").textContent).toContain(two);
		expect(screen.getByTestId(two as string).textContent).toBe("idle");
		expect(passing.run).toHaveBeenCalledTimes(2);
	});
});

/** Runs `run` through the hook, with the dialog's provider around it. */
function Retry({ run }: { run: () => Promise<string> }) {
	const retry = useRetryAfterConfirm();
	const [outcome, setOutcome] = useState("idle");
	return (
		<>
			<button
				type="button"
				onClick={() => {
					retry(run).then(
						(value) => setOutcome(`ok:${value}`),
						(cause: unknown) =>
							setOutcome(
								cause instanceof ConfirmCancelledError
									? "cancelled"
									: `failed:${(cause as Error).message}`,
							),
					);
				}}
			>
				Run
			</button>
			<p data-testid="outcome">{outcome}</p>
		</>
	);
}

describe("useRetryAfterConfirm", () => {
	function renderRetry(run: () => Promise<string>) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ConfirmProvider>
					<Retry run={run} />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		return userEvent.setup();
	}

	it("opens the confirm dialog when the call says CONFIRM_MESSAGE, and runs it once more after a good password", async () => {
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce("saved");
		const user = renderRetry(run);

		await user.click(screen.getByRole("button", { name: "Run" }));
		expect(await screen.findByText("Confirm with your password.")).toBeTruthy();
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));

		await waitFor(() => expect(outcome()).toBe("ok:saved"));
		expect(run).toHaveBeenCalledTimes(2);
		expect(getCsrfToken()).toBe("new");
	});

	it("says the sentence of the server when a code is needed too", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: true,
			recoveryCodesRemaining: 10,
		});
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(confirmRequiredError());
		const user = renderRetry(run);
		await user.click(screen.getByRole("button", { name: "Run" }));
		expect(await screen.findByText(CONFIRM_MESSAGE)).toBeTruthy();
	});

	it("asks only once: a second refusal after the confirmation goes to the caller", async () => {
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(confirmRequiredError());
		const user = renderRetry(run);
		await user.click(screen.getByRole("button", { name: "Run" }));
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(outcome()).toBe(`failed:${CONFIRM_MESSAGE}`));
		expect(run).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("rejects with ConfirmCancelledError when the dialog is cancelled, and does not run the call again", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(confirmRequiredError());
		const user = renderRetry(run);
		await user.click(screen.getByRole("button", { name: "Run" }));
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(outcome()).toBe("cancelled"));
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("opens nothing for any other failure", async () => {
		const run = vi
			.fn<() => Promise<string>>()
			.mockRejectedValue(new Error("Docker is down"));
		const user = renderRetry(run);
		await user.click(screen.getByRole("button", { name: "Run" }));
		await waitFor(() => expect(outcome()).toBe("failed:Docker is down"));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(run).toHaveBeenCalledTimes(1);
	});
});

describe("confirm dialog with a passkey", () => {
	const ask = async () => {
		renderProbe();
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Ask for confirm" }));
		return user;
	};
	const passkeyButton = () =>
		screen.findByRole("button", { name: "Use a passkey" });

	it("offers 'Use a passkey' first, with the password form below, and a tap confirms", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({}));
		api.auth.confirmPasskey.mutate.mockResolvedValue({ csrfToken: "pk" });
		const user = await ask();
		await user.click(await passkeyButton());
		await waitFor(() => expect(outcome()).toBe("resolved"));
		expect(webauthn.startAuthentication).toHaveBeenCalled();
		expect(api.auth.confirmPasskey.mutate).toHaveBeenCalledWith({
			challenge: "c".repeat(43),
			response: { id: "cred" },
		});
		expect(getCsrfToken()).toBe("pk");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("shows the passkey subtitle and keeps the password form as the fallback", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({}));
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		const user = await ask();
		expect(
			await screen.findByText("Use a passkey, or your password and code."),
		).toBeTruthy();
		await passkeyButton();
		await user.type(screen.getByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(outcome()).toBe("resolved"));
		expect(api.auth.confirm.mutate).toHaveBeenCalledWith({ password: "pw" });
		expect(api.auth.confirmPasskey.mutate).not.toHaveBeenCalled();
	});

	it("with the code asked for, one Code field goes along with the passkey", async () => {
		api.totp.status.query.mockResolvedValue({
			enabled: true,
			recoveryCodesRemaining: 10,
		});
		api.auth.status.query.mockResolvedValue(statusOf({ withCode: true }));
		api.auth.confirmPasskey.mutate.mockResolvedValue({ csrfToken: "pk" });
		const user = await ask();
		await passkeyButton();
		// One field for both ways.
		expect(screen.getAllByLabelText("Code")).toHaveLength(1);
		expect(
			(
				screen.getByRole("button", {
					name: "Use a passkey",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.type(screen.getByLabelText("Code"), " 123456 ");
		await user.click(screen.getByRole("button", { name: "Use a passkey" }));
		await waitFor(() => expect(outcome()).toBe("resolved"));
		expect(api.auth.confirmPasskey.mutate).toHaveBeenCalledWith({
			challenge: "c".repeat(43),
			response: { id: "cred" },
			code: "123456",
		});
	});

	it("password and code off here: only the passkey part, with the sentence", async () => {
		api.auth.status.query.mockResolvedValue(
			statusOf({ passwordOff: true, passwordless: true }),
		);
		await ask();
		await passkeyButton();
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
		expect(
			screen.getByText(
				"Confirm with a passkey: password and code are switched off.",
			),
		).toBeTruthy();
	});

	it("Passkey only on the network says which", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({ passwordOff: true }));
		await ask();
		await passkeyButton();
		expect(
			screen.getByText("Confirm with a passkey: your LAN takes passkeys only."),
		).toBeTruthy();
		expect(screen.queryByLabelText("Password")).toBeNull();
	});

	it("a closed prompt shows its sentence and leaves the dialog open", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({}));
		webauthn.startAuthentication.mockRejectedValue(
			Object.assign(new Error("denied"), { name: "NotAllowedError" }),
		);
		const user = await ask();
		await user.click(await passkeyButton());
		expect((await screen.findByRole("alert")).textContent).toContain(
			"The passkey prompt was closed.",
		);
		expect(outcome()).toBe("asking");
	});

	it("without a passkey that works here the dialog is the plain password one", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({ usable: false }));
		await ask();
		await screen.findByLabelText("Password");
		expect(screen.queryByRole("button", { name: "Use a passkey" })).toBeNull();
		expect(screen.getByText("Confirm with your password.")).toBeTruthy();
	});
});

/** A page that asks with a summary of the changes. */
function Summary({ lines }: { lines: readonly string[] }) {
	const { requestConfirm } = useConfirm();
	return (
		<button
			type="button"
			onClick={() => void requestConfirm({ summary: lines })}
		>
			Ask with summary
		</button>
	);
}

/** Two callers of one confirmation. */
function Two() {
	const { requestConfirm } = useConfirm();
	return (
		<>
			<button
				type="button"
				onClick={() => void requestConfirm({ summary: ["A", "B", "A"] })}
			>
				First
			</button>
			<button
				type="button"
				onClick={() => void requestConfirm({ summary: ["B", "C"] })}
			>
				Second
			</button>
		</>
	);
}

describe("confirm dialog: what it confirms and where the focus is", () => {
	function renderWith(lines: readonly string[]) {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ConfirmProvider>
					<Summary lines={lines} />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		return userEvent.setup();
	}

	it("lists the changes it lets through, and puts the focus on the password", async () => {
		const user = renderWith(["Notes from Internet: Hidden → View only"]);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		const list = await screen.findByRole("list", {
			name: "Changes to confirm",
		});
		expect(list.textContent).toBe("Notes from Internet: Hidden → View only");
		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByLabelText("Password")),
		);
	});

	it("cuts a long list after eight lines and says how many more", async () => {
		const lines = Array.from({ length: 11 }, (_, i) => `Change ${i + 1}`);
		const user = renderWith(lines);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		const list = await screen.findByRole("list", {
			name: "Changes to confirm",
		});
		expect(list.querySelectorAll("li")).toHaveLength(9);
		expect(screen.getByText("and 3 more")).toBeTruthy();
	});

	it("a second caller while the dialog is open adds its changes; a repeated line is listed once", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<ConfirmProvider>
					<Two />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "First" }));
		await screen.findByRole("list", { name: "Changes to confirm" });
		// The dialog is modal: the second request comes from code, not from a click on the page behind it.
		fireEvent.click(
			screen.getByRole("button", { name: "Second", hidden: true }),
		);
		const list = screen.getByRole("list", { name: "Changes to confirm" });
		expect(
			[...list.querySelectorAll("li")].map((li) => li.textContent),
		).toEqual(["A", "B", "C"]);
	});

	it("lists nothing when the caller gave no summary", async () => {
		renderProbe();
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Ask for confirm" }));
		await screen.findByLabelText("Password");
		expect(
			screen.queryByRole("list", { name: "Changes to confirm" }),
		).toBeNull();
	});

	it("where only a passkey confirms, the passkey button has the focus", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({ passwordOff: true }));
		const user = renderWith(["x"]);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		const button = await screen.findByRole("button", { name: "Use a passkey" });
		await waitFor(() => expect(document.activeElement).toBe(button));
	});

	it("shows no password field until the status has said what confirms here", async () => {
		let answer!: (value: unknown) => void;
		api.auth.status.query.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const user = renderWith(["x"]);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		expect(screen.queryByLabelText("Password")).toBeNull();
		answer(statusOf(undefined));
		const password = await screen.findByLabelText("Password");
		expect(document.activeElement).toBe(password);
	});

	it("shows the password field after a while when the status call hangs", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		api.auth.status.query.mockReturnValue(new Promise(() => {}));
		const user = renderWith(["x"]);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		expect(screen.queryByLabelText("Password")).toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(3000));
		expect(screen.getByLabelText("Password")).toBeTruthy();
	});

	it("with a passkey and a password the password field keeps the focus", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({}));
		const user = renderWith(["x"]);
		await user.click(screen.getByRole("button", { name: "Ask with summary" }));
		await screen.findByRole("button", { name: "Use a passkey" });
		expect(document.activeElement).toBe(screen.getByLabelText("Password"));
	});
});

function PasskeyAsk() {
	const { requestConfirm } = useConfirm();
	return (
		<button
			type="button"
			onClick={() =>
				void requestConfirm({ passkeyOnly: true }).catch(() => undefined)
			}
		>
			Ask for a passkey
		</button>
	);
}

describe("confirm dialog for what only a passkey confirms", () => {
	const ask = async () => {
		render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<ConfirmProvider>
					<PasskeyAsk />
				</ConfirmProvider>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Ask for a passkey" }));
		return user;
	};

	it("offers no password, though the password works here", async () => {
		api.auth.status.query.mockResolvedValue(statusOf({}));
		await ask();
		await screen.findByRole("button", { name: "Use a passkey" });
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
		expect(screen.getByText("This one takes a passkey.")).toBeTruthy();
	});

	it("says why where no passkey works at this address", async () => {
		api.auth.status.query.mockResolvedValue(
			statusOf({ rpId: "other.example.com" }),
		);
		await ask();
		await screen.findByText(PASSKEY_WRONG_ADDRESS);
		expect(screen.queryByLabelText("Password")).toBeNull();
	});
});
