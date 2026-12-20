import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { mockViewport } from "@/test/media";
import {
	ScreenChromeProvider,
	type ScreenOptions,
	ScreenTitleBar,
	useScreen,
} from "./ScreenChrome";

function Page({ options }: { options: ScreenOptions | null }) {
	useScreen(options);
	return <p>page</p>;
}

const counter = { renders: 0 };
function CountingBar() {
	counter.renders += 1;
	return <ScreenTitleBar titleId="t" fallback="w" />;
}

function StatefulPage() {
	const [n, setN] = useState(0);
	// new objects and a new handler on every render: only the content decides whether the bar updates
	useScreen({
		title: "Docker",
		actions: [{ id: "a", label: "A", icon: "plus", onSelect: () => {} }],
	});
	return (
		<button type="button" onClick={() => setN(n + 1)}>
			again {n}
		</button>
	);
}

function bar(go = vi.fn()) {
	return (
		<GoOverrideContext.Provider value={go}>
			<ScreenTitleBar titleId="t" fallback="Window title" />
		</GoOverrideContext.Provider>
	);
}

function setup(options: ScreenOptions | null, go = vi.fn()) {
	mockViewport(true);
	const ui = (opts: ScreenOptions | null, show = true) => (
		<ScreenChromeProvider>
			<GoOverrideContext.Provider value={go}>
				<ScreenTitleBar titleId="t" fallback="Window title" />
				{show ? <Page options={opts} /> : null}
			</GoOverrideContext.Provider>
		</ScreenChromeProvider>
	);
	const view = render(ui(options));
	return { ...view, ui, go };
}

describe("ScreenChrome", () => {
	it("without useScreen the title bar shows the window's own title", () => {
		render(<ScreenChromeProvider>{bar()}</ScreenChromeProvider>);
		expect(screen.getByText("Window title")).toBeTruthy();
	});

	it("a page app's title bar puts the screen's title after the app's name (P-47)", () => {
		mockViewport(true);
		render(
			<ScreenChromeProvider>
				<ScreenTitleBar
					titleId="t"
					fallback="w"
					appTitle="Docker"
					windowTitle="Docker — Stacks"
				/>
				<Page options={{ title: "immich" }} />
			</ScreenChromeProvider>,
		);
		expect(screen.getByText("Docker — immich")).toBeTruthy();
	});

	it("a screen that only names its app gets the window's own title, which knows the page (the Settings window)", () => {
		mockViewport(true);
		render(
			<ScreenChromeProvider>
				<ScreenTitleBar
					titleId="t"
					fallback="w"
					appTitle="Settings"
					windowTitle="Settings — Access by network"
				/>
				<Page options={{ title: "Settings" }} />
			</ScreenChromeProvider>,
		);
		expect(screen.getByText("Settings — Access by network")).toBeTruthy();
	});

	it("outside a provider the title bar shows the fallback and useScreen does nothing", () => {
		render(
			<>
				{bar()}
				<Page options={{ title: "Docker" }} />
			</>,
		);
		expect(screen.getByText("Window title")).toBeTruthy();
		expect(screen.queryByText("Docker")).toBeNull();
	});

	it("shows the screen's title in place of the window title", () => {
		setup({ title: "Docker" });
		expect(screen.getByText("Docker")).toBeTruthy();
		expect(screen.queryByText("Window title")).toBeNull();
	});

	it("shows the primary action as a primary button; a click navigates in the app, not the browser", async () => {
		const { go } = setup({
			title: "Docker",
			actions: [
				{ id: "new", label: "New stack", primary: true, href: "/docker/new" },
			],
		});
		const button = screen.getByRole("link", { name: "New stack" });
		expect(button.className).toContain("btn-primary");
		expect(button.getAttribute("href")).toBe("/docker/new");
		let prevented = false;
		const last = (e: Event) => {
			prevented = e.defaultPrevented;
			e.preventDefault();
		};
		document.addEventListener("click", last);
		fireEvent.click(button);
		document.removeEventListener("click", last);
		expect(go).toHaveBeenCalledWith("/docker/new");
		expect(prevented).toBe(true);
	});

	it("other actions are icon buttons with their label, and onSelect runs the latest handler", async () => {
		const first = vi.fn();
		const second = vi.fn();
		const { rerender, ui } = setup({
			title: "Docker",
			actions: [
				{ id: "pull", label: "Pull image", icon: "download", onSelect: first },
			],
		});
		rerender(
			ui({
				title: "Docker",
				actions: [
					{
						id: "pull",
						label: "Pull image",
						icon: "download",
						onSelect: second,
					},
				],
			}),
		);
		await userEvent.click(screen.getByRole("button", { name: "Pull image" }));
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledTimes(1);
	});

	it("a disabled action is disabled", () => {
		setup({
			title: "Docker",
			actions: [
				{
					id: "x",
					label: "Do it",
					icon: "plus",
					disabled: true,
					onSelect: vi.fn(),
				},
			],
		});
		expect(
			(screen.getByRole("button", { name: "Do it" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("unmounting the page restores the window title", () => {
		const { rerender, ui } = setup({ title: "Docker" });
		expect(screen.getByText("Docker")).toBeTruthy();
		rerender(ui(null, false));
		expect(screen.queryByText("Docker")).toBeNull();
		expect(screen.getByText("Window title")).toBeTruthy();
	});

	it("null options leave the window title", () => {
		setup(null);
		expect(screen.getByText("Window title")).toBeTruthy();
	});

	it("titleBar content replaces the title, which stays in the page for assistive technology", () => {
		setup({ title: "Terminal", titleBar: <div data-testid="tabs">tabs</div> });
		expect(screen.getByTestId("tabs")).toBeTruthy();
		const title = document.getElementById("t");
		expect(title?.textContent).toBe("Terminal");
		expect(title?.className).toContain("sr-only");
	});

	it("follows a change of title and actions", () => {
		const { rerender, ui } = setup({ title: "Docker" });
		rerender(
			ui({
				title: "Docker",
				subtitle: "7 stacks",
				actions: [
					{ id: "new", label: "New stack", primary: true, href: "/docker/new" },
				],
			}),
		);
		expect(screen.getByRole("link", { name: "New stack" })).toBeTruthy();
	});

	it("a page that re-renders with equal options does not re-render the bar", () => {
		counter.renders = 0;
		render(
			<ScreenChromeProvider>
				<CountingBar />
				<StatefulPage />
			</ScreenChromeProvider>,
		);
		const before = counter.renders;
		act(() => screen.getByRole("button", { name: /again/ }).click());
		act(() => screen.getByRole("button", { name: /again 1/ }).click());
		expect(counter.renders).toBe(before);
	});

	it("two providers keep their own screens", () => {
		render(
			<>
				<ScreenChromeProvider>
					<ScreenTitleBar titleId="a" fallback="A" />
					<Page options={{ title: "One" }} />
				</ScreenChromeProvider>
				<ScreenChromeProvider>
					<ScreenTitleBar titleId="b" fallback="B" />
				</ScreenChromeProvider>
			</>,
		);
		expect(within(document.body).getByText("One")).toBeTruthy();
		expect(screen.getByText("B")).toBeTruthy();
	});
});
