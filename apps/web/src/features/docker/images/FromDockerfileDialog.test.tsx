import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { FromDockerfileDialog } from "./FromDockerfileDialog";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { imageProjects: { create: { mutate: mocks.create } } },
}));

const onCreated = vi.fn();

beforeEach(() => {
	mocks.create.mockReset().mockImplementation(async ({ name }) => ({ name }));
	onCreated.mockReset();
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<FromDockerfileDialog onClose={() => {}} onCreated={onCreated} />
			</ToastProvider>
		</QueryClientProvider>,
	);
});

describe("From Dockerfile", () => {
	it("refuses a name with a capital letter or a space and explains the rule", async () => {
		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Name"), "My App");
		expect(screen.getByText(/lower case/i)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Create" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("creates the project my-app and opens it", async () => {
		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Name"), "my-app");
		expect(screen.getByText("local/my-app:latest")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("my-app"));
		expect(mocks.create).toHaveBeenCalledWith({ name: "my-app" });
	});

	it("shows the server's refusal and stays open", async () => {
		mocks.create.mockRejectedValue(new Error("The name is taken"));
		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Name"), "taken");
		await user.click(screen.getByRole("button", { name: "Create" }));
		expect(await screen.findByText(/The name is taken/)).toBeTruthy();
		expect(onCreated).not.toHaveBeenCalled();
	});
});
