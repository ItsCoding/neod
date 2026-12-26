import type { EnvFileView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { AdvancedPage } from "./AdvancedPage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	settings: {
		env: { get: { query: vi.fn() } },
		reset: { preview: { query: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
// Reset settings and Run setup again have their own tests; here they only have to stand on the page
vi.mock("./ResetCard", () => ({ ResetCard: () => null }));
vi.mock("./RunSetupCard", () => ({ RunSetupCard: () => null }));
const copy = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@/lib/hooks", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/hooks")>()),
	copyText: copy,
}));

const row = (
	key: string,
	over: Partial<EnvFileView["rows"][number]> = {},
): EnvFileView["rows"][number] => ({
	key,
	saved: null,
	running: null,
	hidden: false,
	unreadable: false,
	runningUnreadable: false,
	differs: false,
	...over,
});

const VIEW: EnvFileView = {
	rows: [
		row("NEO_PORT", { saved: "9090", running: "8080", differs: true }),
		row("NEO_FEATURES", { saved: "home,settings", running: "home,settings" }),
		row("NEO_BRIDGE", { saved: "", running: "br0", differs: true }),
		row("SOME_TOKEN", { hidden: true }),
	],
	others: 0,
	lostAt: null,
};

function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], ["settings"]);
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<AdvancedPage />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	api.settings.env.get.query.mockReset().mockResolvedValue(VIEW);
	copy.mockClear();
});

const card = async () => {
	const region = await screen.findByRole("region", { name: "neo.env" });
	await within(region).findByText("NEO_PORT");
	return within(region);
};

const rowOf = (key: string) =>
	screen.getByText(key).closest("tr")?.textContent ?? "";

describe("Settings > Advanced", () => {
	it("shows the file's keys with their values, and hidden where there is none to show", async () => {
		renderPage();
		await card();
		expect(rowOf("NEO_FEATURES")).toContain("home,settings");
		expect(rowOf("SOME_TOKEN")).toContain("hidden");
		// read only
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("says what the server still runs with where the file differs", async () => {
		renderPage();
		await card();
		expect(rowOf("NEO_PORT")).toContain("9090");
		expect(rowOf("NEO_PORT")).toContain("Running: 8080. A restart applies it.");
		expect(rowOf("NEO_BRIDGE")).toContain("(empty)");
		expect(rowOf("NEO_FEATURES")).not.toContain("restart");
	});

	it("copies what is shown, and says of a hidden value only that it is hidden", async () => {
		const user = userEvent.setup();
		renderPage();
		const region = await card();
		await user.click(region.getByRole("button", { name: "Copy" }));
		expect(copy).toHaveBeenCalledWith(
			"NEO_PORT=9090\nNEO_FEATURES=home,settings\nNEO_BRIDGE=\n# SOME_TOKEN is hidden\n",
		);
	});

	it("counts the lines it does not show", async () => {
		api.settings.env.get.query.mockResolvedValue({ ...VIEW, others: 2 });
		renderPage();
		const region = await card();
		expect(
			region.getByText(
				"2 lines of the file are not entries and are not shown.",
			),
		).toBeTruthy();
	});

	it("says of a value it was not given that it cannot be shown, in the file and on the running server", async () => {
		const user = userEvent.setup();
		api.settings.env.get.query.mockResolvedValue({
			rows: [
				row("NEO_PORT", { unreadable: true }),
				row("NEO_HOST", {
					saved: "real",
					runningUnreadable: true,
					differs: true,
				}),
			],
			others: 0,
			lostAt: null,
		});
		renderPage();
		const region = await card();
		expect(rowOf("NEO_PORT")).toContain("cannot be shown");
		expect(rowOf("NEO_PORT")).not.toContain("empty");
		expect(rowOf("NEO_HOST")).toContain(
			"The running value cannot be shown. A restart applies it.",
		);
		expect(rowOf("NEO_HOST")).not.toContain("not set");
		await user.click(region.getByRole("button", { name: "Copy" }));
		expect(copy).toHaveBeenCalledWith(
			"# NEO_PORT cannot be shown\nNEO_HOST=real\n",
		);
	});

	it("says where the file stops being followed", async () => {
		const user = userEvent.setup();
		api.settings.env.get.query.mockResolvedValue({
			rows: [row("NEO_PORT", { unreadable: true })],
			others: 0,
			lostAt: 7,
		});
		renderPage();
		const region = await card();
		expect(
			region.getByText(
				"Line 7 of the file cannot be followed, so no value from it is shown.",
			),
		).toBeTruthy();
		await user.click(region.getByRole("button", { name: "Copy" }));
		expect(copy).toHaveBeenCalledWith(
			"# NEO_PORT cannot be shown\n# line 7 cannot be followed\n",
		);
	});

	it("says why where it cannot be read, with no table", async () => {
		api.settings.env.get.query.mockRejectedValue(
			new Error(
				"Settings and system is view only from Tailscale. Changes need your LAN.",
			),
		);
		renderPage();
		await waitFor(() =>
			expect(
				screen.getByText(/view only from Tailscale/).textContent,
			).toBeTruthy(),
		);
		expect(screen.queryByRole("table")).toBeNull();
		expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
	});

	it("is axe clean", async () => {
		const { container } = renderPage();
		await card();
		expect((await axe(container)).violations).toEqual([]);
	});
});
