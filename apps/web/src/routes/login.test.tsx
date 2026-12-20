import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCsrfToken, setCsrfToken } from "@/lib/session";
import { renderApp } from "@/test/render-app";

const { login, loginTotp, me, features, status } = vi.hoisted(() => ({
	login: vi.fn(),
	loginTotp: vi.fn(),
	me: vi.fn(),
	features: vi.fn(),
	status: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: {
			login: { mutate: login },
			loginTotp: { mutate: loginTotp },
			me: { query: me },
			status: { query: status },
		},
		features: { list: { query: features } },
		health: { get: { query: vi.fn().mockResolvedValue({ version: "0" }) } },
		// /home renders the live Home page; it needs the metrics procedures but no data for these tests.
		metrics: {
			live: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
			history: { query: vi.fn().mockResolvedValue([]) },
		},
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

describe("login page", () => {
	beforeEach(() => {
		login.mockReset();
		me.mockReset();
		features.mockReset();
		status.mockReset();
		status.mockResolvedValue({ needsSetup: false });
		setCsrfToken(null);
	});

	it("sends a fresh install (no owner yet) to /setup", async () => {
		status.mockResolvedValue({ needsSetup: true });

		const router = renderApp("/login");

		await waitFor(() => expect(router.state.location.pathname).toBe("/setup"));
	});

	it("sends a visitor who is signed in already on to the start app instead of showing the form", async () => {
		me.mockResolvedValue({ csrfToken: "tok" });
		features.mockResolvedValue(["home"]);
		const router = renderApp("/login");

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(login).not.toHaveBeenCalled();
	});

	it("submits the password, keeps the csrf token in memory and routes to the start app (the shell opens the Overview and its address is /home)", async () => {
		login.mockResolvedValue({ kind: "session", csrfToken: "tok" });
		me.mockResolvedValueOnce(null).mockResolvedValue({ csrfToken: "tok" });
		features.mockResolvedValue(["home"]);
		const router = renderApp("/login");
		const user = userEvent.setup();

		await user.type(await screen.findByLabelText("Password"), "correct horse");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(login.mock.calls[0]?.[0]).toEqual({ password: "correct horse" });
		expect(getCsrfToken()).toBe("tok");
		expect(
			await screen.findByRole("region", { name: "Overview" }),
		).toBeTruthy();
	});

	it("shows the server message for a wrong password and stays on /login", async () => {
		login.mockRejectedValue(new Error("Wrong password"));
		const router = renderApp("/login");
		const user = userEvent.setup();

		await user.type(await screen.findByLabelText("Password"), "nope");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toBe("Wrong password");
		expect(router.state.location.pathname).toBe("/login");
	});
});

/** A failed tRPC call carrying the server's `neoCode`, as the browser client sees it. */
function trpcError(message: string, neoCode: string) {
	return new TRPCClientError(message, {
		result: { error: { message, code: -32600, data: { neoCode } } },
	} as unknown as ConstructorParameters<typeof TRPCClientError>[1]);
}

describe("login page: second step (TOTP)", () => {
	beforeEach(() => {
		login.mockReset();
		loginTotp.mockReset();
		me.mockReset();
		features.mockReset();
		status.mockReset();
		status.mockResolvedValue({ needsSetup: false });
		login.mockResolvedValue({ kind: "code", challenge: "ch-1" });
		setCsrfToken(null);
	});

	/** Types the password and waits for the code field, the second step. */
	async function reachCodeStep(user: ReturnType<typeof userEvent.setup>) {
		await user.type(await screen.findByLabelText("Password"), "correct horse");
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		return screen.findByLabelText("Code");
	}

	it("asks for the code after a password that needs TOTP, then signs in and routes to the start app (the shell opens the Overview and its address is /home)", async () => {
		loginTotp.mockResolvedValue({ kind: "session", csrfToken: "tok" });
		me.mockResolvedValueOnce(null).mockResolvedValue({ csrfToken: "tok" });
		features.mockResolvedValue(["home"]);
		const router = renderApp("/login");
		const user = userEvent.setup();

		const code = await reachCodeStep(user);
		expect(screen.queryByLabelText("Password")).toBeNull();
		expect(screen.getByText(/wait for the next one/)).toBeTruthy();
		await user.type(code, "123456");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(loginTotp).toHaveBeenCalledWith({
			challenge: "ch-1",
			code: "123456",
		});
		expect(getCsrfToken()).toBe("tok");
	});

	it("accepts a recovery code in the same field", async () => {
		loginTotp.mockResolvedValue({ kind: "session", csrfToken: "tok" });
		me.mockResolvedValueOnce(null).mockResolvedValue({ csrfToken: "tok" });
		features.mockResolvedValue(["home"]);
		const router = renderApp("/login");
		const user = userEvent.setup();

		await user.type(await reachCodeStep(user), "k7f2q-9xw3m");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(loginTotp).toHaveBeenCalledWith({
			challenge: "ch-1",
			code: "k7f2q-9xw3m",
		});
	});

	it("shows the server message for a wrong code and keeps the challenge", async () => {
		loginTotp
			.mockRejectedValueOnce(trpcError("Wrong code", "INVALID"))
			.mockResolvedValueOnce({ kind: "session", csrfToken: "tok" });
		me.mockResolvedValueOnce(null).mockResolvedValue({ csrfToken: "tok" });
		features.mockResolvedValue(["home"]);
		const router = renderApp("/login");
		const user = userEvent.setup();

		await user.type(await reachCodeStep(user), "000000");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		expect((await screen.findByRole("alert")).textContent).toBe("Wrong code");
		expect(screen.getByLabelText("Code")).toBeTruthy();
		expect(router.state.location.pathname).toBe("/login");

		await user.clear(screen.getByLabelText("Code"));
		await user.type(screen.getByLabelText("Code"), "123456");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(router.state.location.pathname).toBe("/home"));
		expect(loginTotp).toHaveBeenLastCalledWith({
			challenge: "ch-1",
			code: "123456",
		});
	});

	it("returns to the password step with a message when the challenge expired", async () => {
		loginTotp.mockRejectedValue(trpcError("Expired", "UNAUTHENTICATED"));
		const router = renderApp("/login");
		const user = userEvent.setup();

		await user.type(await reachCodeStep(user), "123456");
		await user.click(screen.getByRole("button", { name: "Sign in" }));

		expect((await screen.findByRole("alert")).textContent).toBe(
			"Your sign-in expired. Enter your password again.",
		);
		expect(await screen.findByLabelText("Password")).toBeTruthy();
		expect(screen.queryByLabelText("Code")).toBeNull();
		expect(loginTotp).toHaveBeenCalledTimes(1);
		expect(router.state.location.pathname).toBe("/login");
	});

	it("goes back to the password step with Back without asking the server", async () => {
		const user = userEvent.setup();
		renderApp("/login");

		await reachCodeStep(user);
		await user.click(screen.getByRole("button", { name: "Back" }));

		expect(await screen.findByLabelText("Password")).toBeTruthy();
		expect(screen.queryByLabelText("Code")).toBeNull();
		expect(loginTotp).not.toHaveBeenCalled();
	});
});
