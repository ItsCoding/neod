/**
 * Navigation that never reloads the document: Tabs, table rows and menu link items go through `useGo`, and `useGo`
 * goes to the nearest router unless a `GoOverrideContext` says otherwise (the shell's launcher and menus).
 */
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	GoOverrideContext,
	NavLink,
	useGo,
	useGoAndClose,
} from "@/components/shell/nav";
import { Kebab } from "@/components/ui/menu";
import { Table } from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";

/** A router whose every page shows `node`; any path matches (a splat), so only the location matters. */
function renderIn(node: ReactNode, initial = "/start") {
	const root = createRootRoute({
		component: () => (
			<>
				{node}
				<Outlet />
			</>
		),
	});
	const any = createRoute({
		getParentRoute: () => root,
		path: "$",
		component: () => null,
	});
	const index = createRoute({
		getParentRoute: () => root,
		path: "/",
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([index, any]),
		history: createMemoryHistory({ initialEntries: [initial] }),
	});
	render(<RouterProvider router={router} />);
	return router;
}

/** Clicks and reports whether the app cancelled the browser's own navigation (a document load otherwise). */
function click(el: Element, init?: MouseEventInit): boolean {
	let prevented = false;
	const last = (e: Event) => {
		prevented = e.defaultPrevented;
		e.preventDefault(); // keeps jsdom from "navigating"
	};
	document.addEventListener("click", last);
	fireEvent.click(el, init);
	document.removeEventListener("click", last);
	return prevented;
}

const where = (router: { state: { location: { href: string } } }) =>
	router.state.location.href;

describe("Tabs with links", () => {
	const items = [
		{ id: "overview", label: "Overview", href: "/machines/web01" },
		{ id: "console", label: "Console", href: "/machines/web01/console" },
	];

	it("a plain click navigates through the router and cancels the browser's own navigation", async () => {
		const changed = vi.fn();
		const router = renderIn(
			<Tabs items={items} value="overview" onValueChange={changed} />,
		);
		const tab = await screen.findByRole("tab", { name: "Console" });
		// Prevented default action: no document load.
		expect(click(tab)).toBe(true);
		await waitFor(() => expect(where(router)).toBe("/machines/web01/console"));
		expect(changed).toHaveBeenCalledWith("console");
	});

	it("a modified click is left to the browser (new tab)", async () => {
		const router = renderIn(<Tabs items={items} value="overview" />);
		const tab = await screen.findByRole("tab", { name: "Console" });
		expect(click(tab, { ctrlKey: true })).toBe(false);
		expect(click(tab, { metaKey: true })).toBe(false);
		expect(click(tab, { shiftKey: true })).toBe(false);
		expect(where(router)).toBe("/start");
	});

	it("buttons without href still only switch the value", async () => {
		const changed = vi.fn();
		const router = renderIn(
			<Tabs
				items={[
					{ id: "a", label: "A" },
					{ id: "b", label: "B" },
				]}
				defaultValue="a"
				onValueChange={changed}
			/>,
		);
		await userEvent.click(await screen.findByRole("tab", { name: "B" }));
		expect(changed).toHaveBeenCalledWith("b");
		expect(where(router)).toBe("/start");
	});
});

describe("table rows with an href", () => {
	mockViewport(true);
	const rows = [{ id: "a", name: "alpha" }];
	const table = (onNavigate?: (href: string) => void) => (
		<Table
			columns={[
				{ key: "name", label: "Name" },
				{
					key: "link",
					label: "Link",
					render: () => <a href="/elsewhere">inner link</a>,
				},
			]}
			rows={rows}
			rowKey={(r) => r.id}
			rowHref={(r) => `/things/${r.id}`}
			onNavigate={onNavigate}
		/>
	);

	it("navigates through the router by default (no window.location.assign)", async () => {
		const router = renderIn(table());
		await userEvent.click(await screen.findByText("alpha"));
		await waitFor(() => expect(where(router)).toBe("/things/a"));
	});

	it("onNavigate still wins over the router", async () => {
		const navigated: string[] = [];
		const router = renderIn(table((href) => navigated.push(href)));
		await userEvent.click(await screen.findByText("alpha"));
		expect(navigated).toEqual(["/things/a"]);
		expect(where(router)).toBe("/start");
	});

	it("a click on a link inside the row is not a row click", async () => {
		const router = renderIn(table());
		const link = await screen.findByText("inner link");
		link.addEventListener("click", (e) => e.preventDefault());
		await userEvent.click(link);
		expect(where(router)).toBe("/start");
	});
});

describe("menu link items", () => {
	it("a plain click navigates through the router and closes the menu", async () => {
		mockViewport(true);
		const router = renderIn(
			<Kebab items={[{ label: "Open it", href: "/docker/images?pull=1" }]} />,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Open it" }),
		);
		await waitFor(() => expect(where(router)).toBe("/docker/images?pull=1"));
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
	});

	it("keeps the href for open-in-new-tab and a modified click", async () => {
		mockViewport(true);
		const router = renderIn(
			<Kebab items={[{ label: "Open it", href: "/docker/images" }]} />,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		const item = await screen.findByRole("menuitem", { name: "Open it" });
		expect(item.getAttribute("href")).toBe("/docker/images");
		expect(click(item, { ctrlKey: true })).toBe(false);
		expect(where(router)).toBe("/start");
	});

	it("link items of the phone action sheet navigate client-side too", async () => {
		mockViewport(false);
		const router = renderIn(
			<Kebab items={[{ label: "Open it", href: "/docker/volumes" }]} />,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "More actions" }),
		);
		await userEvent.click(await screen.findByRole("link", { name: "Open it" }));
		await waitFor(() => expect(where(router)).toBe("/docker/volumes"));
	});
});

function GoButton({ to }: { to: string }) {
	const go = useGo();
	return (
		<button type="button" onClick={() => go(to)}>
			go {to}
		</button>
	);
}

describe("GoOverrideContext", () => {
	it("useGo pushes to the nearest router without an override", async () => {
		const router = renderIn(<GoButton to="/a" />);
		await userEvent.click(await screen.findByRole("button", { name: "go /a" }));
		await waitFor(() => expect(where(router)).toBe("/a"));
	});

	it("an override takes the navigation instead of the router", async () => {
		const taken: string[] = [];
		const router = renderIn(
			<GoOverrideContext.Provider value={(href) => taken.push(href)}>
				<GoButton to="/a" />
				<NavLink href="/b">link b</NavLink>
			</GoOverrideContext.Provider>,
		);
		await userEvent.click(await screen.findByRole("button", { name: "go /a" }));
		await userEvent.click(screen.getByRole("link", { name: "link b" }));
		expect(taken).toEqual(["/a", "/b"]);
		expect(where(router)).toBe("/start");
	});

	it("a null provider (a window) hands the navigation back to the router below it", async () => {
		const taken: string[] = [];
		const router = renderIn(
			<GoOverrideContext.Provider value={(href) => taken.push(href)}>
				<GoOverrideContext.Provider value={null}>
					<GoButton to="/inside" />
				</GoOverrideContext.Provider>
			</GoOverrideContext.Provider>,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "go /inside" }),
		);
		await waitFor(() => expect(where(router)).toBe("/inside"));
		expect(taken).toEqual([]);
	});
});

function Delete() {
	const goAndClose = useGoAndClose();
	return (
		<button type="button" onClick={() => goAndClose("/machines")}>
			delete
		</button>
	);
}

describe("useGoAndClose", () => {
	const fakeWindow = (close = vi.fn()): WindowApi => ({
		id: "w1",
		key: "machine:web01",
		focused: true,
		close,
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	});

	it("outside a window (the phone shell, a page on its own) it only navigates", async () => {
		const router = renderIn(<Delete />, "/machines/web01");
		await userEvent.click(await screen.findByText("delete"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/machines"),
		);
	});

	it("in the window of a native app it replaces the screen with the list and keeps the window", async () => {
		const close = vi.fn();
		const go = vi.fn();
		const holdsHref = vi.fn(() => true);
		const router = renderIn(
			<GoOverrideContext.Provider value={go}>
				<WindowContext.Provider
					value={{
						window: { ...fakeWindow(close), key: "machines", holdsHref },
						visible: true,
					}}
				>
					<Delete />
				</WindowContext.Provider>
			</GoOverrideContext.Provider>,
			"/machines/web01",
		);
		await userEvent.click(await screen.findByText("delete"));
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/machines"),
		);
		expect(holdsHref).toHaveBeenCalledWith("/machines");
		expect(close).not.toHaveBeenCalled();
		expect(go).not.toHaveBeenCalled();
		// REPLACE: the detail is not left behind in the app's stack.
		router.history.back();
		expect(router.state.location.pathname).not.toBe("/machines/web01");
	});

	it("in a window of an app that is not native it still navigates and then closes the window", async () => {
		const close = vi.fn();
		const go = vi.fn();
		renderIn(
			<GoOverrideContext.Provider value={go}>
				<WindowContext.Provider
					value={{ window: fakeWindow(close), visible: true }}
				>
					<Delete />
				</WindowContext.Provider>
			</GoOverrideContext.Provider>,
		);
		await userEvent.click(await screen.findByText("delete"));
		expect(go).toHaveBeenCalledWith("/machines");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("in a window it navigates (the window's blocker opens the list) and then closes the window", async () => {
		const close = vi.fn();
		const order: string[] = [];
		const go = vi.fn((href: string) => order.push(`go ${href}`));
		close.mockImplementation(() => order.push("close"));
		renderIn(
			<GoOverrideContext.Provider value={go}>
				<WindowContext.Provider
					value={{ window: fakeWindow(close), visible: true }}
				>
					<Delete />
				</WindowContext.Provider>
			</GoOverrideContext.Provider>,
		);
		await userEvent.click(await screen.findByText("delete"));
		expect(order).toEqual(["go /machines", "close"]);
	});
});
