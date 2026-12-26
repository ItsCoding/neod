import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AppsSettings, parseDays } from "./AppsSettings";

const api = vi.hoisted(() => ({
	apps: { settings: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const STORED = { root: null, offload: { share: null, days: 7 } };
const mount = (name: string) => ({ spec: { name } });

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
	api.apps.settings.get.query.mockReset().mockResolvedValue(STORED);
	api.apps.settings.set.mutate.mockReset();
	api.storage.mounts.list.query
		.mockReset()
		.mockResolvedValue([mount("nas-media"), mount("nas-apps")]);
});

describe("parseDays", () => {
	it("takes 0 to 365 and nothing else", () => {
		expect(parseDays("0")).toEqual({ ok: true, value: 0 });
		expect(parseDays(" 365 ")).toEqual({ ok: true, value: 365 });
		expect(parseDays("366").ok).toBe(false);
		expect(parseDays("-1").ok).toBe(false);
		expect(parseDays("1.5").ok).toBe(false);
		expect(parseDays("").ok).toBe(false);
	});
});

describe("Apps settings", () => {
	it("shows the stored values: the default folder, Off and 7 days", async () => {
		renderWith(<AppsSettings />);
		expect(
			((await screen.findByLabelText("App folder")) as HTMLInputElement).value,
		).toBe("");
		expect(
			(screen.getByLabelText("Offload idle apps to") as HTMLSelectElement)
				.value,
		).toBe("");
		expect(
			(screen.getByLabelText(/Days without use/) as HTMLInputElement).value,
		).toBe("7");
	});

	it("offers Off and every NAS share, and saves the folder, share and days", async () => {
		const user = userEvent.setup();
		api.apps.settings.set.mutate.mockResolvedValue({
			root: "/srv/stacks/work",
			offload: { share: "nas-apps", days: 14 },
		});
		renderWith(<AppsSettings />);
		const select = (await screen.findByLabelText(
			"Offload idle apps to",
		)) as HTMLSelectElement;
		await waitFor(() =>
			expect([...select.options].map((option) => option.text)).toEqual([
				"Off",
				"nas-apps",
				"nas-media",
			]),
		);
		const save = screen.getByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await user.type(screen.getByLabelText("App folder"), "/srv/stacks/work");
		await user.selectOptions(select, "nas-apps");
		const days = screen.getByLabelText(/Days without use/);
		await user.clear(days);
		await user.type(days, "14");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.apps.settings.set.mutate).toHaveBeenCalledWith({
				root: "/srv/stacks/work",
				offload: { share: "nas-apps", days: 14 },
			}),
		);
		expect(await screen.findByText("Apps settings saved")).toBeTruthy();
	});

	it("choosing Off again saves no share", async () => {
		const user = userEvent.setup();
		api.apps.settings.get.query.mockResolvedValue({
			root: null,
			offload: { share: "nas-apps", days: 7 },
		});
		api.apps.settings.set.mutate.mockResolvedValue(STORED);
		renderWith(<AppsSettings />);
		const select = await screen.findByLabelText("Offload idle apps to");
		await waitFor(() =>
			expect((select as HTMLSelectElement).value).toBe("nas-apps"),
		);
		await user.selectOptions(select, "Off");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.apps.settings.set.mutate).toHaveBeenCalledWith({
				root: null,
				offload: { share: null, days: 7 },
			}),
		);
	});

	it("days outside 0 to 365 are said and cannot be saved", async () => {
		const user = userEvent.setup();
		api.apps.settings.get.query.mockResolvedValue({
			root: null,
			offload: { share: "nas-apps", days: 7 },
		});
		renderWith(<AppsSettings />);
		const days = await screen.findByLabelText(/Days without use/);
		await user.clear(days);
		await user.type(days, "400");
		expect(screen.getByText("Choose between 0 and 365 days.")).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Save" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("keeps a folder typed while the save ran, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		api.apps.settings.set.mutate.mockImplementationOnce(
			(next) =>
				new Promise((resolve) => {
					finish = () => resolve(next);
				}),
		);
		renderWith(<AppsSettings />);
		const folder = (await screen.findByLabelText(
			"App folder",
		)) as HTMLInputElement;
		await user.type(folder, "/srv/stacks/work");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(folder, "-two");
		await act(async () => finish());
		expect(await screen.findByText("Apps settings saved")).toBeTruthy();
		expect(folder.value).toBe("/srv/stacks/work-two");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
	});

	it("says what the server refused, and keeps what was typed", async () => {
		const user = userEvent.setup();
		api.apps.settings.set.mutate.mockRejectedValue(
			new Error(
				"The app folder must be below the Stacks folder or a folder on a NAS share.",
			),
		);
		renderWith(<AppsSettings />);
		await user.type(await screen.findByLabelText("App folder"), "/etc");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect((await screen.findByRole("alert")).textContent).toContain(
			"must be below the Stacks folder",
		);
		expect(
			(screen.getByLabelText("App folder") as HTMLInputElement).value,
		).toBe("/etc");
	});
});
