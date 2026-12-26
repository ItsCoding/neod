import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { RetentionCard } from "./DockerSettingsPage";

const api = vi.hoisted(() => ({
	settings: {
		docker: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const STORED = { deployCount: 50, deployDays: 90, revisionsKept: 20 };

function renderWith(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	api.settings.docker.get.query.mockReset().mockResolvedValue(STORED);
	api.settings.docker.set.mutate.mockReset();
});

describe("Docker retention", () => {
	it("shows the stored values: today's 50 deployments, 90 days and 20 revisions", async () => {
		renderWith(<RetentionCard />);
		expect(
			(
				(await screen.findByLabelText(
					/Deployments kept per stack/,
				)) as HTMLInputElement
			).value,
		).toBe("50");
		expect(
			(screen.getByLabelText(/Deployment history kept/) as HTMLInputElement)
				.value,
		).toBe("90");
		expect(
			(screen.getByLabelText(/Stack revisions kept/) as HTMLInputElement).value,
		).toBe("20");
	});

	it("says a value outside its bounds and does not save", async () => {
		const user = userEvent.setup();
		renderWith(<RetentionCard />);
		const count = await screen.findByLabelText(/Deployments kept per stack/);
		await user.clear(count);
		await user.type(count, "5");
		expect(
			screen.getByText("Choose between 10 and 200 deployments."),
		).toBeTruthy();
		const save = screen.getByRole("button", { name: "Save" });
		expect(save.getAttribute("aria-disabled")).toBe("true");
		await user.click(save);
		expect(api.settings.docker.set.mutate).not.toHaveBeenCalled();
	});

	it("saves the three values together when one of them changed", async () => {
		const user = userEvent.setup();
		api.settings.docker.set.mutate.mockResolvedValue({
			deployCount: 50,
			deployDays: 90,
			revisionsKept: 7,
		});
		renderWith(<RetentionCard />);
		const revisions = await screen.findByLabelText(/Stack revisions kept/);
		await user.clear(revisions);
		await user.type(revisions, "7");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.settings.docker.set.mutate).toHaveBeenCalledWith({
				deployCount: 50,
				deployDays: 90,
				revisionsKept: 7,
			}),
		);
	});

	it("keeps what was typed while the save ran, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		api.settings.docker.set.mutate.mockImplementationOnce(
			(next) =>
				new Promise((resolve) => {
					finish = () => resolve(next);
				}),
		);
		renderWith(<RetentionCard />);
		const revisions = (await screen.findByLabelText(
			/Stack revisions kept/,
		)) as HTMLInputElement;
		await user.clear(revisions);
		await user.type(revisions, "7");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.settings.docker.set.mutate).toHaveBeenCalled(),
		);
		const days = screen.getByLabelText(
			/Deployment history kept/,
		) as HTMLInputElement;
		await user.clear(days);
		await user.type(days, "30");
		await act(async () => finish());
		expect(await screen.findByText("Retention saved")).toBeTruthy();
		expect(days.value).toBe("30");
		expect(revisions.value).toBe("7");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
	});

	it("says that lowering a value removes older history on the next deploy", async () => {
		renderWith(<RetentionCard />);
		expect(
			await screen.findByText(/removes the older history on the next deploy/),
		).toBeTruthy();
	});
});
