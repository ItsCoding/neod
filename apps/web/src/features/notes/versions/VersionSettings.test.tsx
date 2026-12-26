import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { VersionSettings } from "./VersionSettings";

const api = vi.hoisted(() => ({
	versions: { settings: vi.fn(), setSettings: vi.fn() },
}));
vi.mock("../queries", () => ({ useNotesApi: () => api }));

const STORED = {
	everyMinutes: 10,
	keepAllHours: 24,
	dailyDays: 30,
	weeklyWeeks: 52,
};
const read = (settings: typeof STORED) => ({
	settings,
	bytes: 0,
	versions: 0,
	pages: 0,
	named: 0,
});

describe("the version settings", () => {
	it("keeps what was typed while the save ran, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		api.versions.settings.mockResolvedValue(read(STORED));
		api.versions.setSettings.mockImplementationOnce(
			(next: typeof STORED) =>
				new Promise<void>((resolve) => {
					finish = () => {
						api.versions.settings.mockResolvedValue(read(next));
						resolve();
					};
				}),
		);
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<VersionSettings readOnly={false} />
				</ToastProvider>
			</QueryClientProvider>,
		);
		const every = (await screen.findByLabelText(
			"While you edit, keep one every",
		)) as HTMLInputElement;
		const days = screen.getByLabelText(
			"Then one per day for",
		) as HTMLInputElement;
		await user.clear(every);
		await user.type(every, "15");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.clear(days);
		await user.type(days, "60");
		await act(async () => finish());
		expect(await screen.findByText("Version settings saved")).toBeTruthy();
		expect(days.value).toBe("60");
		expect(every.value).toBe("15");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
	});
});
