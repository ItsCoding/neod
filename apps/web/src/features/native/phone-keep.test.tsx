import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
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
		// the frames of the apps follow their lists and the second computers
		machines: { watch: idle() },
		stacks: { watch: idle() },
		terminal: { sessions: { watch: idle() } },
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
			<>
				<input
					aria-label="note"
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
				<a href="/machines">all machines</a>
			</>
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
	"activity",
];
/** Seven apps besides the Overview: opening them all makes the Overview the oldest of eight. */
const OTHERS = [
	"Machines",
	"Docker",
	"Terminal",
	"Notes",
	"Files",
	"Settings",
	"Activity",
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
					<ConfirmProvider>
						<PhoneShell apps={appsFor(FEATURES)} initialOpen={initialOpen} />
					</ConfirmProvider>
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
		await waitFor(() => expect(mounted()).toContain("activity"));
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
		await waitFor(() => expect(mounted()).toContain("activity"));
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

describe("PhoneShell: Back and a link from another app", () => {
	const compose = () =>
		screen.queryByLabelText("compose") as HTMLInputElement | null;
	const question = () =>
		screen.findByRole("dialog", { name: "Discard unsaved changes?" });
	const back = () => screen.getByRole("button", { name: "Back to Machines" });

	it("Back asks first: Keep editing keeps the text, Discard changes leaves", async () => {
		const user = userEvent.setup();
		renderShell("/machines/web01");
		await user.type(await screen.findByLabelText("compose"), "services:");
		await user.click(back());
		await question();
		await user.click(screen.getByRole("button", { name: "Keep editing" }));
		expect(compose()?.value).toBe("services:");

		await user.click(back());
		await question();
		await user.click(screen.getByRole("button", { name: "Discard changes" }));
		await waitFor(() => expect(compose()).toBeNull());
	});

	it("a link from another app asks too, and asks again after Keep editing", async () => {
		const user = userEvent.setup();
		renderShell("/machines/web01");
		await user.type(await screen.findByLabelText("compose"), "services:");
		const dock = screen.getByRole("navigation", { name: "Dock" });
		for (let time = 0; time < 2; time++) {
			await user.click(within(dock).getByRole("button", { name: "Overview" }));
			await user.click(
				await screen.findByRole("link", { name: "all machines" }),
			);
			await question();
			await user.click(screen.getByRole("button", { name: "Keep editing" }));
			expect(compose()?.value).toBe("services:");
		}
	});

	it("asks nothing on a screen with nothing to lose", async () => {
		const user = userEvent.setup();
		renderShell("/machines/web01");
		await screen.findByLabelText("compose");
		await user.click(back());
		await waitFor(() => expect(compose()).toBeNull());
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
