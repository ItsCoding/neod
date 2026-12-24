import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	type RenderOptions,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { TerminalAccessCard } from "./TerminalAccessCard";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	status: vi.fn(),
	enroll: vi.fn(),
	installTmux: vi.fn(),
	remove: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		machines: {
			terminal: {
				status: { query: mocks.status },
				enroll: { mutate: mocks.enroll },
				installTmux: { mutate: mocks.installTmux },
				remove: { mutate: mocks.remove },
			},
		},
	},
}));

const NOT_ENROLLED = { enrolled: false, user: null, tmux: null };
const ENROLLED = { enrolled: true, user: "devuser", tmux: true };

function renderCard(
	state: "running" | "stopped" = "running",
	wrapper?: RenderOptions["wrapper"],
) {
	const machine = detailOf({ ...DEBIAN, state });
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<TerminalAccessCard m={machine} />
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
		{ wrapper },
	);
	return machine;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.features.mockResolvedValue(["machines", "terminal", "terminal.vms"]);
	mocks.status.mockResolvedValue(NOT_ENROLLED);
	mocks.enroll.mockResolvedValue(ENROLLED);
	mocks.remove.mockResolvedValue(NOT_ENROLLED);
	mocks.confirm.mockResolvedValue({ csrfToken: "fresh" });
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
});

describe("TerminalAccessCard", () => {
	it("is not there without terminal.vms", async () => {
		mocks.features.mockResolvedValue(["machines", "terminal"]);
		renderCard();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(screen.queryByText("Terminal access")).toBeNull();
		expect(mocks.status).not.toHaveBeenCalled();
	});

	it("sets up the access with the account and password, then shows who it is for", async () => {
		const user = userEvent.setup();
		const machine = renderCard();
		await user.type(await screen.findByLabelText("Account"), "devuser");
		await user.type(screen.getByLabelText("Password"), "s3cret pass");
		await user.click(
			screen.getByRole("button", { name: "Set up terminal access" }),
		);
		await waitFor(() =>
			expect(mocks.enroll).toHaveBeenCalledWith({
				name: machine.name,
				user: "devuser",
				password: "s3cret pass",
			}),
		);
		expect(await screen.findByText("devuser")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open terminal" })).toBeTruthy();
		// The password does not stay on the page.
		expect(screen.queryByLabelText("Password")).toBeNull();
	});

	it("checks the fields before calling the server", async () => {
		const user = userEvent.setup();
		renderCard();
		const submit = await screen.findByRole("button", {
			name: "Set up terminal access",
		});
		await user.click(submit);
		expect(
			await screen.findByText("Enter the account to log in as."),
		).toBeTruthy();
		await user.type(screen.getByLabelText("Account"), "devuser");
		await user.click(submit);
		expect(
			await screen.findByText("Enter the account's password."),
		).toBeTruthy();
		await user.clear(screen.getByLabelText("Account"));
		await user.type(screen.getByLabelText("Account"), "Root; reboot");
		await user.type(screen.getByLabelText("Password"), "x");
		await user.click(submit);
		expect(await screen.findByText(/lowercase letters/)).toBeTruthy();
		expect(mocks.enroll).not.toHaveBeenCalled();
	});

	it("shows the server's reason, such as a wrong password", async () => {
		mocks.enroll.mockRejectedValue(
			trpcError("Wrong user or password", "INVALID"),
		);
		const user = userEvent.setup();
		renderCard();
		await user.type(await screen.findByLabelText("Account"), "devuser");
		await user.type(screen.getByLabelText("Password"), "nope");
		await user.click(
			screen.getByRole("button", { name: "Set up terminal access" }),
		);
		expect(await screen.findByText("Wrong user or password")).toBeTruthy();
		expect(screen.getByLabelText("Password")).toBeTruthy();
	});

	it("asks for the password again after the sign-in prompt and then retries", async () => {
		mocks.enroll
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(ENROLLED);
		const user = userEvent.setup();
		renderCard();
		await user.type(await screen.findByLabelText("Account"), "devuser");
		await user.type(screen.getByLabelText("Password"), "s3cret pass");
		await user.click(
			screen.getByRole("button", { name: "Set up terminal access" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toBeTruthy();
		expect(mocks.enroll).toHaveBeenCalledTimes(1);
	});

	it("does not offer the form while the machine is stopped", async () => {
		renderCard("stopped");
		expect(await screen.findByText(/Start .* first\./)).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Set up terminal access" })
				.hasAttribute("disabled"),
		).toBe(true);
	});

	it("links to a new session on the machine and warns when tmux is missing", async () => {
		mocks.status.mockResolvedValue({ ...ENROLLED, tmux: false });
		const machine = renderCard();
		const link = await screen.findByRole("link", { name: "Open terminal" });
		expect(link.getAttribute("href")).toBe(
			`/terminal/new?target=${encodeURIComponent(machine.name)}`,
		);
		expect(screen.getByText("tmux is not installed")).toBeTruthy();
	});

	it("installs tmux with the sudo password, sends it once, clears it and shows the result (2c.7)", async () => {
		mocks.status.mockResolvedValue({ ...ENROLLED, tmux: false });
		mocks.installTmux.mockResolvedValue({ ...ENROLLED, tmux: true });
		const user = userEvent.setup();
		const machine = renderCard();
		const field = await screen.findByLabelText(/sudo password/i);
		expect(field.getAttribute("type")).toBe("password");
		// Nothing without a password.
		expect(
			screen
				.getByRole("button", { name: "Install tmux" })
				.hasAttribute("disabled"),
		).toBe(true);
		await user.type(field, "hunter2");
		await user.click(screen.getByRole("button", { name: "Install tmux" }));
		await waitFor(() =>
			expect(mocks.installTmux).toHaveBeenCalledWith({
				name: machine.name,
				password: "hunter2",
			}),
		);
		await waitFor(() =>
			expect(screen.queryByText("tmux is not installed")).toBeNull(),
		);
		expect(screen.queryByLabelText(/sudo password/i)).toBeNull();
	});

	it("says what went wrong when the install fails, keeps the form and clears the password", async () => {
		mocks.status.mockResolvedValue({ ...ENROLLED, tmux: false });
		mocks.installTmux.mockRejectedValue(
			trpcError("Wrong password or no sudo rights", "INVALID"),
		);
		const user = userEvent.setup();
		renderCard();
		await user.type(await screen.findByLabelText(/sudo password/i), "nope");
		await user.click(screen.getByRole("button", { name: "Install tmux" }));
		expect(
			await screen.findByText("Wrong password or no sudo rights"),
		).toBeTruthy();
		expect(
			(screen.getByLabelText(/sudo password/i) as HTMLInputElement).value,
		).toBe("");
	});

	it("offers no install when tmux is there or not known yet", async () => {
		mocks.status.mockResolvedValue({ ...ENROLLED, tmux: null });
		renderCard();
		await screen.findByRole("link", { name: "Open terminal" });
		expect(screen.queryByRole("button", { name: "Install tmux" })).toBeNull();
	});

	it("removes the access after a confirmation and says what stays in the machine", async () => {
		mocks.status.mockResolvedValue(ENROLLED);
		const user = userEvent.setup();
		const machine = renderCard();
		await user.click(await screen.findByRole("button", { name: "Remove…" }));
		expect(screen.getByText("neo-terminal")).toBeTruthy();
		expect(mocks.remove).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Remove access" }));
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenCalledWith({ name: machine.name }),
		);
		expect(
			await screen.findByRole("button", { name: "Set up terminal access" }),
		).toBeTruthy();
	});
});

describe("the terminal access form on a phone", () => {
	it("keeps its app mounted while a password is typed", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderCard("running", Kept);
		const password = await screen.findByLabelText(/Password/);
		expect(held()).toBe(false);
		await user.type(password, "local test password");
		expect(held()).toBe(true);
		await user.clear(password);
		expect(held()).toBe(false);
	});
});
