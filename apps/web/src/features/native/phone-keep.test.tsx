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
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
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

const FEATURES: FeatureId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"notes",
	"settings",
	"desktop",
];
/** Six apps besides the Overview: opening them all makes the Overview the oldest of seven. */
const OTHERS = ["Machines", "Docker", "Terminal", "Notes", "Files", "Settings"];

beforeEach(() => {
	localStorage.clear();
	mocks.features.mockReset().mockResolvedValue(FEATURES);
	mockViewport(false);
});

function renderShell() {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ThemeProvider>
				<ToastProvider>
					<PhoneShell apps={appsFor(FEATURES)} initialOpen="/home" />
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
	it("is not dropped by the 7th app: the next oldest one is", async () => {
		const user = userEvent.setup();
		renderShell();
		await user.type(await screen.findByLabelText("note"), "draft");
		for (const title of OTHERS) await openFromLibrary(user, title);
		await waitFor(() => expect(mounted()).toContain("settings"));
		expect(mounted()).toContain("home");
		expect(mounted()).not.toContain("machines");
		expect(mounted()).toHaveLength(6);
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
		await waitFor(() => expect(mounted()).toContain("settings"));
		expect(mounted()).not.toContain("home");
	});
});
