import { PRESS_BUTTON, RUN_CLI } from "@neo/shared";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCsrfToken, setCsrfToken } from "@/lib/session";
import { renderApp } from "@/test/render-app";

const mocks = vi.hoisted(() => ({
	status: vi.fn(),
	setup: vi.fn(),
	login: vi.fn(),
	approval: vi.fn(),
	me: vi.fn(),
	features: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: {
			status: { query: mocks.status },
			setup: { mutate: mocks.setup },
			login: { mutate: mocks.login },
			approval: { mutate: mocks.approval },
			me: { query: mocks.me },
		},
		features: { list: { query: mocks.features } },
		health: { get: { query: vi.fn().mockResolvedValue({ version: "0" }) } },
		host: {
			info: {
				query: vi.fn().mockResolvedValue({
					hostname: "neo-host",
					os: "Debian 13",
					timeZone: "UTC",
				}),
			},
		},
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		// the shell behind the form, once signed in: neo Drop listens from every page
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

const TOKEN = "setup-token-value";
const PASSWORD = "correct horse battery";

async function fillSetup() {
	const user = userEvent.setup();
	// The page renders once the setup guard has read the status.
	await user.type(await screen.findByLabelText("Setup token"), TOKEN);
	await user.type(screen.getByLabelText("Admin password"), PASSWORD);
	await user.type(screen.getByLabelText("Confirm password"), PASSWORD);
	await user.click(screen.getByRole("button", { name: "Create admin" }));
}

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	setCsrfToken(null);
	mocks.status.mockResolvedValue({ needsSetup: true });
});

describe("setup page", () => {
	it("prefills the setup token from the ?token= link", async () => {
		renderApp(`/setup?token=${TOKEN}`);

		expect(
			await screen.findByLabelText<HTMLInputElement>("Setup token"),
		).toHaveProperty("value", TOKEN);
	});

	it("takes the token out of the address (and the history) once it is in the form", async () => {
		const router = renderApp(`/setup?token=${TOKEN}`);
		const field = await screen.findByLabelText<HTMLInputElement>("Setup token");
		await waitFor(() => expect(router.state.location.search).toEqual({}));
		expect(router.state.location.href).toBe("/setup");
		// The form keeps what it read: the same element (no remount) still holds it, and so does the one the page shows now.
		expect(field.isConnected).toBe(true);
		expect(field.value).toBe(TOKEN);
		expect(screen.getByLabelText<HTMLInputElement>("Setup token")).toBe(field);
		expect(screen.getByLabelText<HTMLInputElement>("Setup token").value).toBe(
			TOKEN,
		);
	});

	it("signs in with the password just set and opens home", async () => {
		mocks.setup.mockResolvedValue({ ok: true });
		mocks.login.mockResolvedValue({ kind: "session", csrfToken: "tok" });
		mocks.me.mockResolvedValue({ csrfToken: "tok" });
		mocks.features.mockResolvedValue(["home"]);
		const router = renderApp("/setup");

		await fillSetup();

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(mocks.setup.mock.calls[0]?.[0]).toEqual({
			token: TOKEN,
			password: PASSWORD,
		});
		expect(mocks.login.mock.calls[0]?.[0]).toEqual({ password: PASSWORD });
		expect(getCsrfToken()).toBe("tok");
	});

	it("the first browser is a new device: it waits for the NUC's approval, then signs in and opens home", async () => {
		mocks.setup.mockResolvedValue({ ok: true });
		mocks.login.mockResolvedValue({
			kind: "approval",
			challenge: "ch",
			via: "button",
			code: "k7m2qx",
			expiresAt: Date.now() + 120_000,
		});
		mocks.approval
			.mockResolvedValueOnce("waiting")
			.mockResolvedValue("approved");
		mocks.me.mockResolvedValue({ csrfToken: "tok" });
		mocks.features.mockResolvedValue(["home"]);
		const router = renderApp("/setup");

		await fillSetup();

		expect(await screen.findByText(PRESS_BUTTON)).toBeTruthy();
		expect(screen.getByText(RUN_CLI)).toBeTruthy();
		expect(screen.getByText("sudo neo device approve k7m2qx")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/setup");
		await waitFor(() => expect(router.state.location.pathname).toBe("/home"), {
			timeout: 8000,
		});
		expect(mocks.approval).toHaveBeenCalledWith({ challenge: "ch" });
		expect(getCsrfToken()).toBe("tok");
	}, 15000);

	it("with the gateway built, asks for the names after the password and skip opens home", async () => {
		mocks.setup.mockResolvedValue({ ok: true });
		mocks.login.mockResolvedValue({ kind: "session", csrfToken: "tok" });
		mocks.me.mockResolvedValue({ csrfToken: "tok" });
		mocks.features.mockResolvedValue(["home", "gateway"]);
		const router = renderApp("/setup");

		await fillSetup();

		expect(await screen.findByText("Names and certificate")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/setup");
		const user = userEvent.setup();
		await user.click(screen.getByLabelText(/Set up later in Settings/));
		await user.click(
			screen.getByRole("button", { name: "Continue without names" }),
		);
		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
	});

	it("goes to /login when the sign-in after setup fails", async () => {
		mocks.setup.mockResolvedValue({ ok: true });
		mocks.login.mockRejectedValue(new Error("Invalid credentials"));
		// Setup is open when the page loads; once the owner exists, the login page renders rather than sending us back.
		mocks.status
			.mockResolvedValueOnce({ needsSetup: true })
			.mockResolvedValue({ needsSetup: false });
		const router = renderApp("/setup");

		await fillSetup();

		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("shows the server message and stays on /setup when the token is wrong", async () => {
		mocks.setup.mockRejectedValue(new Error("Setup token is invalid"));
		const router = renderApp("/setup");

		await fillSetup();

		expect((await screen.findByRole("alert")).textContent).toBe(
			"Setup token is invalid",
		);
		expect(router.state.location.pathname).toBe("/setup");
	});

	it("redirects to /login once an owner exists", async () => {
		mocks.status.mockResolvedValue({ needsSetup: false });

		const router = renderApp("/setup");

		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
		expect(mocks.setup).not.toHaveBeenCalled();
	});
});

describe("setup page: the form says what it needs", () => {
	it("says where the token comes from and that it expires, and what comes next", async () => {
		renderApp("/setup");
		expect(
			await screen.findByRole("heading", { name: "Claim this host" }),
		).toBeTruthy();
		expect(screen.getByText("sudo neo setup-token")).toBeTruthy();
		expect(screen.getByText(/It works for 30 minutes/)).toBeTruthy();
		expect(screen.getByText("Approve this browser")).toBeTruthy();
	});

	it("checks the length of the password while it is typed, and holds the button back with the reason until it is long enough", async () => {
		renderApp("/setup");
		const user = userEvent.setup();
		const password = await screen.findByLabelText("Admin password");
		await user.type(password, "short");
		const rule = () => screen.getByText("At least 12 characters");
		expect(rule().className).not.toContain("is-ok");
		expect(
			screen
				.getByRole("button", { name: "Create admin" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await user.type(password, " enough chars");
		expect(rule().className).toContain("is-ok");
		expect(
			screen
				.getByRole("button", { name: "Create admin" })
				.getAttribute("aria-disabled"),
		).toBeNull();
	});

	it("focuses the token field first", async () => {
		renderApp("/setup");
		const token = await screen.findByLabelText("Setup token");
		expect(document.activeElement).toBe(token);
	});

	it("focuses the password when the setup link brought the token", async () => {
		renderApp(`/setup?token=${TOKEN}`);
		const password = await screen.findByLabelText("Admin password");
		expect(document.activeElement).toBe(password);
	});

	it("says at once whether the two passwords match", async () => {
		renderApp("/setup");
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Admin password"), PASSWORD);
		await user.type(screen.getByLabelText("Confirm password"), "correct");
		expect(screen.getByText("The passwords do not match yet")).toBeTruthy();
		await user.type(
			screen.getByLabelText("Confirm password"),
			" horse battery",
		);
		expect(screen.getByText("The passwords match")).toBeTruthy();
	});

	it("has a reveal toggle and the autocomplete values a password manager needs", async () => {
		renderApp("/setup");
		const user = userEvent.setup();
		const password = (await screen.findByLabelText(
			"Admin password",
		)) as HTMLInputElement;
		expect(password.autocomplete).toBe("new-password");
		expect(
			(screen.getByLabelText("Confirm password") as HTMLInputElement)
				.autocomplete,
		).toBe("new-password");
		expect(
			document.querySelector<HTMLInputElement>('input[name="username"]')
				?.autocomplete,
		).toBe("username");
		const [reveal] = screen.getAllByRole("button", { name: "Show password" });
		if (reveal) await user.click(reveal);
		expect(password.type).toBe("text");
	});
});
