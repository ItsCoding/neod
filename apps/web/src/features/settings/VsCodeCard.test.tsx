import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { VsCodeCard } from "./VsCodeCard";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	vscode: { settings: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function mount() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return {
		...render(
			<QueryClientProvider client={queryClient}>
				<ToastProvider>
					<ConfirmProvider>
						<VsCodeCard />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		),
		queryClient,
	};
}

const field = async () =>
	(await screen.findByLabelText(
		/Stop an idle server after/,
	)) as HTMLInputElement;
const save = () =>
	screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

beforeEach(() => {
	api.features.list.query.mockResolvedValue(["vscode"]);
	api.vscode.settings.get.query.mockResolvedValue({ idleMinutes: 30 });
	api.vscode.settings.set.mutate.mockImplementation(
		async (patch: { idleMinutes: number }) => patch,
	);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("VsCodeCard", () => {
	it("shows nothing while the feature is off, and does not read the setting", async () => {
		api.features.list.query.mockResolvedValue(["terminal"]);
		const { container } = mount();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		expect(api.vscode.settings.get.query).not.toHaveBeenCalled();
	});

	it("shows the idle time, the Open VSX note, and is axe clean", async () => {
		const { container } = mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		expect(container.textContent).toContain("Open VSX");
		expect(container.textContent).toContain("Microsoft marketplace");
		expect(save().disabled).toBe(true);
		expect((await axe(container)).violations).toEqual([]);
	});

	const NO_GUESTS =
		"VS Code opens only in the neod desktop. Guests are not possible: it can run any command on this server.";

	it("says why guests never get it, only with app-login", async () => {
		mount();
		await field();
		expect(screen.queryByText(NO_GUESTS)).toBeNull();
		cleanup();

		api.features.list.query.mockResolvedValue([
			"vscode",
			"app-login",
			"gateway",
		]);
		mount();
		expect(await screen.findByText(NO_GUESTS)).toBeTruthy();
	});

	it("saves a new idle time", async () => {
		mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "90");
		await user.click(save());
		await waitFor(() =>
			expect(api.vscode.settings.set.mutate).toHaveBeenCalledWith({
				idleMinutes: 90,
			}),
		);
		expect(await screen.findByText("VS Code settings saved")).toBeTruthy();
	});

	it.each(["4", "1441", "2.5", ""])("does not save %j", async (value) => {
		mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		if (value) await user.type(input, value);
		expect(save().getAttribute("aria-disabled")).toBe("true");
		await user.click(save());
		expect(api.vscode.settings.set.mutate).not.toHaveBeenCalled();
	});

	it("counts the unsaved change, and Discard puts the saved time back", async () => {
		mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "90");
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Discard" }));
		expect(input.value).toBe("30");
		expect(screen.queryByText("1 unsaved change")).toBeNull();
		expect(api.vscode.settings.set.mutate).not.toHaveBeenCalled();
	});

	it("keeps a time typed while the save ran, without a notice about that save", async () => {
		let finish: () => void = () => {};
		api.vscode.settings.set.mutate.mockImplementationOnce(
			(patch: { idleMinutes: number }) =>
				new Promise((resolve) => {
					finish = () => resolve(patch);
				}),
		);
		mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "45");
		await user.click(save());
		await user.clear(input);
		await user.type(input, "60");
		await act(async () => finish());
		expect(await screen.findByText("VS Code settings saved")).toBeTruthy();
		expect(input.value).toBe("60");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
	});

	it("says nothing where the time was changed elsewhere to what is typed", async () => {
		const client = mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "45");
		api.vscode.settings.get.query.mockResolvedValue({ idleMinutes: 45 });
		await act(() => client.queryClient.invalidateQueries());
		await waitFor(() =>
			expect(screen.queryByText("1 unsaved change")).toBeNull(),
		);
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});

	it("says why a save failed", async () => {
		api.vscode.settings.set.mutate.mockRejectedValue(
			new Error("Disk is full."),
		);
		mount();
		const input = await field();
		await waitFor(() => expect(input.value).toBe("30"));
		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "45");
		await user.click(save());
		expect(await screen.findByText("Could not save")).toBeTruthy();
		expect(screen.getByText("Disk is full.")).toBeTruthy();
	});
});
