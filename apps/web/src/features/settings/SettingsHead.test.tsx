import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { SettingsHead } from "./SettingsHead";

const host = (over: Partial<AppHost> = {}): AppHost => ({
	kind: "window",
	app: "settings",
	wide: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
	...over,
});

function Declared() {
	const options = useScreenState()?.options;
	return (
		<p data-testid="declared">
			{options ? `${options.title}|${options.subtitle ?? ""}` : "nothing"}
		</p>
	);
}

function renderHead(
	inHost: AppHost | null,
	current: "names" | "backups" = "names",
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], ["settings", "settings.network"]);
	const head = (
		<SettingsHead
			current={current}
			title={current === "names" ? "Names & DNS" : "Backups"}
			subtitle="What neod reaches"
		/>
	);
	return render(
		<QueryClientProvider client={client}>
			{inHost ? (
				<AppHostContext.Provider value={inHost}>
					<ScreenChromeProvider>
						{head}
						<Declared />
					</ScreenChromeProvider>
				</AppHostContext.Provider>
			) : (
				head
			)}
		</QueryClientProvider>,
	);
}

describe("SettingsHead", () => {
	it("falls back to the section's own line when the page gives no subtitle", () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(["features"], ["settings", "settings.network"]);
		render(
			<QueryClientProvider client={client}>
				<SettingsHead current="names" />
			</QueryClientProvider>,
		);
		expect(screen.getByText("Names, certificate, private DNS")).toBeTruthy();
	});

	it("is the page header with the breadcrumb and the section tabs outside the native shell", () => {
		renderHead(null);
		expect(
			screen.getByRole("heading", { level: 1, name: "Names & DNS" }),
		).toBeTruthy();
		expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeTruthy();
		expect(
			screen.getByRole("tablist", { name: "Settings sections" }),
		).toBeTruthy();
		expect(screen.getByText("What neod reaches")).toBeTruthy();
	});

	describe("in a desktop window", () => {
		it("keeps the app's name in the title bar and heads the page with its own title, without breadcrumb or tabs", () => {
			renderHead(host());
			expect(screen.getByTestId("declared").textContent).toBe("Settings|");
			expect(
				screen.getByRole("heading", { level: 1, name: "Names & DNS" }),
			).toBeTruthy();
			expect(screen.getByText("What neod reaches")).toBeTruthy();
			expect(
				screen.queryByRole("navigation", { name: "Breadcrumb" }),
			).toBeNull();
			expect(screen.queryByRole("tablist")).toBeNull();
			// the sidebar is there: no way back to draw
			expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
		});

		it("names the Backups app in its title bar", () => {
			renderHead(host({ app: "backups" }), "backups");
			expect(screen.getByTestId("declared").textContent).toBe("Backups|");
			expect(
				screen.getByRole("heading", { level: 1, name: "Backups" }),
			).toBeTruthy();
		});

		it("in a window too narrow for its sidebar adds the way back to the list", () => {
			renderHead(host({ wide: false }));
			const back = screen.getByRole("link", { name: "Settings" });
			expect(back.getAttribute("href")).toBe("/settings");
		});
	});

	describe("on the phone", () => {
		it("declares the page's title to the navigation bar and draws no heading, tabs or back link of its own", () => {
			renderHead(host({ kind: "phone", wide: false }));
			expect(screen.getByTestId("declared").textContent).toBe("Names & DNS|");
			expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
			expect(screen.queryByRole("tablist")).toBeNull();
			expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
			// the bar shows the title only: the subtitle stays on the page
			expect(screen.getByText("What neod reaches")).toBeTruthy();
		});
	});
});
