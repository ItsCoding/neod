import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { appsFor } from "@/features/desktop/builtin-apps";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { useWindowCloseGuard } from "@/lib/window";
import { mockViewport } from "@/test/media";
import PhoneShell from "./PhoneShell";

const mocks = vi.hoisted(() => ({ features: vi.fn() }));
const idle = vi.hoisted(() => () => ({
	subscribe: () => ({ unsubscribe: () => {} }),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		// the frame of the Machines app follows the machines and the second computers
		machines: { watch: idle() },
		boxes: { watch: idle() },
		desktop: { services: { list: { query: vi.fn().mockResolvedValue([]) } } },
	},
}));

// The pages are tested where they live: one stands for "a page with unsaved text", the others for any app.
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => {
		const [text, setText] = useState("");
		useWindowCloseGuard(text ? "Unsaved." : null);
		return (
			<input
				aria-label="note"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
		);
	},
}));

// A screen below the root of its app: what a compose tab is.
vi.mock("@/features/machines/detail/MachineDetailPage", () => ({
	resolveTab: () => "overview",
	MachineDetailPage: () => {
		const [text, setText] = useState("");
		useWindowCloseGuard(text ? "Unsaved." : null);
		return (
			<input
				aria-label="compose"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
		);
	},
}));

const FEATURES: FeatureId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"notes",
	"settings",
	"desktop",
	"desktop.services",
];
/** Seven apps besides the Overview: opening them all makes the Overview the oldest of eight. */
const OTHERS = [
	"Machines",
	"Docker",
	"Terminal",
	"Notes",
	"Files",
	"Settings",
	"Browser",
];

beforeEach(() => {
	localStorage.clear();
	mocks.features.mockReset().mockResolvedValue(FEATURES);
	mockViewport(false);
});

function renderShell(initialOpen = "/home") {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ThemeProvider>
				<ToastProvider>
					<PhoneShell apps={appsFor(FEATURES)} initialOpen={initialOpen} />
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
}

const mounted = () =>
	[...document.querySelectorAll<HTMLElement>("[data-phone-app]")].map(
		(el) => el.dataset.phoneApp,
	);

async function openFromLibrary(
	user: ReturnType<typeof userEvent.setup>,
	title: string,
) {
	const dock = screen.getByRole("navigation", { name: "Dock" });
	await user.click(within(dock).getByRole("button", { name: /library|apps/i }));
	const library = document.querySelector<HTMLElement>(".nx-phone-lib");
	await user.click(
		await within(library as HTMLElement).findByRole("button", { name: title }),
	);
}

describe("PhoneShell: an app with unsaved work", () => {
	it("is not dropped, and does not take one of the six places of the others", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.type(await screen.findByLabelText("note"), "draft");
		for (const title of OTHERS) await openFromLibrary(user, title);
		await waitFor(() => expect(mounted()).toContain("browser"));
		expect(mounted()).toContain("home");
		// seven others: the oldest of them goes
		expect(mounted()).not.toContain("machines");
		expect(mounted()).toHaveLength(7);
		expect((screen.getByLabelText("note") as HTMLInputElement).value).toBe(
			"draft",
		);
	});

	it("is dropped again once the work is saved", async () => {
		const user = userEvent.setup();
		renderShell();
		const note = await screen.findByLabelText("note");
		await user.type(note, "x");
		await user.clear(note);
		for (const title of OTHERS) await openFromLibrary(user, title);
		await waitFor(() => expect(mounted()).toContain("browser"));
		expect(mounted()).not.toContain("home");
	});
});

describe("PhoneShell: the dock icon of the app in front", () => {
	it("leaves a screen with unsaved work where it is, and says why", async () => {
		const user = userEvent.setup();
		renderShell("/machines/web01");
		await user.type(await screen.findByLabelText("compose"), "services:");
		const dock = screen.getByRole("navigation", { name: "Dock" });
		await user.click(within(dock).getByRole("button", { name: "Machines" }));
		expect((screen.getByLabelText("compose") as HTMLInputElement).value).toBe(
			"services:",
		);
		expect(
			await screen.findByText("This screen has unsaved work"),
		).toBeTruthy();
	});
});
