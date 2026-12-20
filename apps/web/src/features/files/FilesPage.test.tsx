import { RouterProvider } from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";

import { useId } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { createWindowRouter } from "@/features/desktop/window-router";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { type WindowApi, WindowContext } from "@/lib/window";
import type { FilesBrowserProps } from "./FilesBrowser";
import { filesHref } from "./FilesPage";
import { FilesSidebarSlot } from "./sidebar-slot";
import { registerTerminalCd } from "./terminal-bridge";

// The browser itself needs the API; the page is tested through the props it hands the browser. The first pane (the one with the
// toolbar's extra buttons) is `props`, the second `second`.
const browser = vi.hoisted(() => ({
	props: undefined as FilesBrowserProps | undefined,
	second: undefined as FilesBrowserProps | undefined,
}));
vi.mock("./FilesBrowser", () => ({
	FilesBrowser: (props: FilesBrowserProps) => {
		const mount = useId();
		const first = props.barExtra !== undefined;
		if (first) browser.props = props;
		else browser.second = props;
		return (
			<div data-testid={first ? "pane-a" : "pane-b"} data-mount={mount}>
				{props.barExtra}
			</div>
		);
	},
}));

function windowApi(): WindowApi {
	return {
		id: "w1",
		key: "files",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	};
}

/** What the app frame says about a Files window: wide or not. Without it the page is in no frame (plain component tests). */
const windowHost = (wide = true): AppHost => ({
	kind: "window",
	app: "files",
	wide,
	measured: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
});

/** A Files window at `href`: its own router (the page table's row), inside a window context. */
async function mountAt(href: string, host: AppHost | null = null) {
	const port = { open: vi.fn(() => true), leave: vi.fn() };
	const win = createWindowRouter(href, port);
	const api = windowApi();
	render(
		<WindowContext.Provider value={{ window: api, visible: true }}>
			<AppHostContext.Provider value={host}>
				<ToastProvider>
					{host ? <FilesSidebarSlot /> : null}
					<RouterProvider router={win.router} />
				</ToastProvider>
			</AppHostContext.Provider>
		</WindowContext.Provider>,
	);
	await waitFor(() => expect(browser.props).toBeDefined());
	return { router: win.router, api, port };
}
describe("filesHref", () => {
	it("is the plain page without a folder or an instance", () => {
		expect(filesHref(undefined, undefined)).toBe("/files");
	});

	it("carries the folder and the instance of the window", () => {
		expect(filesHref("/srv/stacks", "k3j2h1")).toBe(
			"/files?path=%2Fsrv%2Fstacks&instance=k3j2h1",
		);
	});
});

describe("the Files window page", () => {
	beforeEach(() => {
		browser.props = undefined;
	});

	it("shows the folder of its address and keeps the folder shown in the address", async () => {
		const { router, port } = await mountAt("/files?path=%2Fetc");
		expect(browser.props?.initialPath).toBe("/etc");
		// only the window follows a folder handed down (the terminal panel does not)
		expect(browser.props?.followInitialPath).toBe(true);
		act(() => browser.props?.onPathChange?.("/etc/ssh"));
		await waitFor(() =>
			expect(router.state.location.href).toBe("/files?path=%2Fetc%2Fssh"),
		);
		// A folder change is a replace in the same window: nothing else opens.
		expect(port.open).not.toHaveBeenCalled();
	});

	it("keeps the window's instance in its address: a folder change and an open file stay in the window", async () => {
		const { router, port } = await mountAt("/files?instance=k3j2h1");
		act(() => browser.props?.onPathChange?.("/var"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				"/files?instance=k3j2h1&path=%2Fvar",
			),
		);
		act(() => browser.props?.onFileChange?.("/var/log"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				"/files?instance=k3j2h1&path=%2Fvar&file=%2Fvar%2Flog",
			),
		);
		expect(port.open).not.toHaveBeenCalled();
	});

	it("keeps the second pane's folder (split) in the address too", async () => {
		const { router } = await mountAt(
			"/files?instance=k3j2h1&path=%2Fetc&split=%2Fsrv",
		);
		act(() => browser.props?.onPathChange?.("/etc/ssh"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				"/files?instance=k3j2h1&path=%2Fetc%2Fssh&split=%2Fsrv",
			),
		);
	});

	it("opens the file of ?file= in its folder and keeps the open file in the address", async () => {
		const { router, port } = await mountAt("/files?file=%2Fetc%2Fssh%2Fconfig");
		// no folder in the address: the file's own folder is shown
		expect(browser.props?.initialPath).toBe("/etc/ssh");
		expect(browser.props?.file).toBe("/etc/ssh/config");
		act(() => browser.props?.onPathChange?.("/etc/ssh"));
		act(() => browser.props?.onFileChange?.(null));
		await waitFor(() =>
			expect(router.state.location.href).toBe("/files?path=%2Fetc%2Fssh"),
		);
		act(() => browser.props?.onFileChange?.("/etc/ssh/sshd_config"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				"/files?path=%2Fetc%2Fssh&file=%2Fetc%2Fssh%2Fsshd_config",
			),
		);
		expect(port.open).not.toHaveBeenCalled();
	});

	it("a folder change closes the open file in the address", async () => {
		const { router } = await mountAt(
			"/files?path=%2Fetc%2Fssh&file=%2Fetc%2Fssh%2Fconfig",
		);
		act(() => browser.props?.onPathChange?.("/etc"));
		act(() => browser.props?.onFileChange?.(null));
		await waitFor(() =>
			expect(router.state.location.href).toBe("/files?path=%2Fetc"),
		);
	});

	it("offers 'Open this folder in the terminal' to the host's files opened from a session this device controls, and only then", async () => {
		const cd = vi.fn();
		const off = registerTerminalCd("k3j2h1a9b0", cd);
		const { port } = await mountAt("/files?path=%2Fetc&session=k3j2h1a9b0");
		act(() => browser.props?.onOpenInTerminal?.("/etc"));
		expect(cd).toHaveBeenCalledWith("/etc");
		// the Terminal comes forward
		expect(port.open).toHaveBeenCalledWith("/terminal/k3j2h1a9b0");
		off();
	});

	it("offers no 'Open this folder in the terminal' without a session, or when the session's terminal is not controlled here", async () => {
		await mountAt("/files?path=%2Fetc");
		expect(browser.props?.onOpenInTerminal).toBeUndefined();
		cleanup();
		browser.props = undefined;
		await mountAt("/files?path=%2Fetc&session=k3j2h1a9b0");
		expect(
			(browser.props as FilesBrowserProps | undefined)?.onOpenInTerminal,
		).toBeUndefined();
	});

	it("asks before the window closes while the editor is dirty or an upload runs", async () => {
		const { api } = await mountAt("/files");
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(null);
		act(() => browser.props?.onDirtyChange?.(true));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(
			expect.stringContaining("unsaved changes"),
		);
		act(() => browser.props?.onDirtyChange?.(false));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(null);
		act(() => browser.props?.onUploadingChange?.(true));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(
			expect.stringContaining("upload is still running"),
		);
		act(() => browser.props?.onUploadingChange?.(false));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(null);
	});
});

describe("the Files window split in two panes", () => {
	beforeEach(() => {
		browser.props = undefined;
		browser.second = undefined;
	});
	const WIN = "/files?instance=k3j2h1";
	const splitButton = () => screen.getByRole("button", { name: "Split" });
	const side = () => document.querySelector("aside.fb-side") as HTMLElement;

	it("has a Split toggle only in the Files app window", async () => {
		await mountAt(`${WIN}&path=%2Fetc`);
		expect(screen.queryByRole("button", { name: "Split" })).toBeNull();
		cleanup();
		await mountAt(`${WIN}&path=%2Fetc`, windowHost());
		expect(splitButton().getAttribute("aria-pressed")).toBe("false");
		expect(screen.queryByTestId("pane-b")).toBeNull();
	});

	it("ignores `split` outside the Files window (the phone, the classic layout)", async () => {
		await mountAt(`${WIN}&path=%2Fetc&split=%2Fvar`);
		expect(screen.queryByTestId("pane-b")).toBeNull();
		expect(browser.second).toBeUndefined();
	});

	it("splits at the folder of the first pane and writes it to the address; the toggle shows it is on", async () => {
		const { router } = await mountAt(`${WIN}&path=%2Fetc`, windowHost());
		act(() => browser.props?.onPathChange?.("/etc"));
		fireEvent.click(splitButton());
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`${WIN}&path=%2Fetc&split=%2Fetc`,
			),
		);
		expect(await screen.findByTestId("pane-b")).toBeTruthy();
		expect(browser.second?.initialPath).toBe("/etc");
		expect(splitButton().getAttribute("aria-pressed")).toBe("true");
	});

	it("splits at the home folder when the address names none, once the browser has said which it is", async () => {
		const { router } = await mountAt(WIN, windowHost());
		// the browser has not told yet: nothing to start the second pane at
		expect(splitButton().hasAttribute("disabled")).toBe(true);
		act(() => browser.props?.onPathChange?.("/home/user"));
		await waitFor(() =>
			expect(splitButton().hasAttribute("disabled")).toBe(false),
		);
		fireEvent.click(splitButton());
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`${WIN}&path=%2Fhome%2Fuser&split=%2Fhome%2Fuser`,
			),
		);
	});

	it("the shortcut Ctrl+backslash toggles it while the focus is in the window", async () => {
		const { router } = await mountAt(`${WIN}&path=%2Fetc`, windowHost());
		act(() => browser.props?.onPathChange?.("/etc"));
		const pane = screen.getByTestId("pane-a");
		const backslash = String.fromCharCode(92);
		fireEvent.keyDown(pane, { key: backslash, ctrlKey: true });
		await waitFor(() =>
			expect(router.state.location.href).toContain("&split=%2Fetc"),
		);
		// other chords are not ours
		fireEvent.keyDown(pane, { key: backslash });
		fireEvent.keyDown(pane, {
			key: "|",
			code: "Backslash",
			ctrlKey: true,
			shiftKey: true,
		});
		fireEvent.keyDown(pane, { key: "k", ctrlKey: true });
		expect(router.state.location.href).toContain("&split=");
		// where the backslash needs Alt (AltGr on a PC arrives as Ctrl+Alt, Option on a Mac) the key still says what it typed
		fireEvent.keyDown(pane, { key: backslash, ctrlKey: true, altKey: true });
		await waitFor(() =>
			expect(router.state.location.href).not.toContain("split"),
		);
		// and the key's place counts on layouts that type it another way
		fireEvent.keyDown(pane, { key: "ß", code: "Backslash", ctrlKey: true });
		await waitFor(() =>
			expect(router.state.location.href).toContain("&split="),
		);
		fireEvent.keyDown(pane, { key: backslash, ctrlKey: true });
		await waitFor(() =>
			expect(router.state.location.href).not.toContain("split"),
		);
	});

	it("restores two panes from an address with `split`, and the second pane's folder changes only `split`", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&split=%2Fsrv`,
			windowHost(),
		);
		expect(await screen.findByTestId("pane-b")).toBeTruthy();
		expect(browser.props?.initialPath).toBe("/etc");
		expect(browser.second?.initialPath).toBe("/srv");
		act(() => browser.second?.onPathChange?.("/srv/stacks"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`${WIN}&path=%2Fetc&split=%2Fsrv%2Fstacks`,
			),
		);
		act(() => browser.props?.onPathChange?.("/etc/ssh"));
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`${WIN}&path=%2Fetc%2Fssh&split=%2Fsrv%2Fstacks`,
			),
		);
	});

	it("is side by side in a wide window and stacked in a narrow one", async () => {
		await mountAt(`${WIN}&path=%2Fetc&split=%2Fsrv`, windowHost(true));
		const split = () => document.querySelector(".fb-split") as HTMLElement;
		expect(split().className).toMatch(/is-on/);
		expect(split().className).not.toMatch(/is-stacked/);
		cleanup();
		await mountAt(`${WIN}&path=%2Fetc&split=%2Fsrv`, windowHost(false));
		expect(split().className).toMatch(/is-stacked/);
	});

	it("the pane last pressed or focused is the active one, and the sidebar draws only for it", async () => {
		await mountAt(`${WIN}&path=%2Fetc&split=%2Fsrv`, windowHost());
		const paneOf = (id: string) =>
			screen.getByTestId(id).parentElement as HTMLElement;
		await waitFor(() => expect(browser.props?.sidebarSlot).toBe(side()));
		expect(paneOf("pane-a").className).toMatch(/is-active/);
		expect(paneOf("pane-b").className).not.toMatch(/is-active/);
		// the places and the tree go where the person works; the other pane draws nothing there
		expect(browser.second?.sidebarSlot).toBeNull();
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		expect(paneOf("pane-b").className).toMatch(/is-active/);
		expect(paneOf("pane-a").className).not.toMatch(/is-active/);
		expect(browser.second?.sidebarSlot).toBe(side());
		expect(browser.props?.sidebarSlot).toBeNull();
		fireEvent.focus(screen.getByTestId("pane-a"));
		expect(paneOf("pane-a").className).toMatch(/is-active/);
		expect(browser.second?.sidebarSlot).toBeNull();
	});

	it("a press on the Split toggle (in the first pane's toolbar) does not make the first pane the active one", async () => {
		await mountAt(`${WIN}&path=%2Fetc&split=%2Fsrv`, windowHost());
		const paneB = screen.getByTestId("pane-b").parentElement as HTMLElement;
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		fireEvent.pointerDown(splitButton());
		fireEvent.focus(splitButton());
		expect(paneB.className).toMatch(/is-active/);
	});

	it("split off with the first pane active keeps its folder and open file", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		fireEvent.click(splitButton());
		await waitFor(() =>
			expect(router.state.location.href).toBe(
				`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts`,
			),
		);
		expect(screen.queryByTestId("pane-b")).toBeNull();
	});

	it("split off with the second pane active makes its folder the window's folder, without the first pane's file", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		fireEvent.click(splitButton());
		await waitFor(() =>
			expect(router.state.location.href).toBe(`${WIN}&path=%2Fsrv`),
		);
		expect(screen.queryByTestId("pane-b")).toBeNull();
		// the first pane is now the one that shows it
		expect(browser.props?.initialPath).toBe("/srv");
	});

	it("the window's close guard counts unsaved text and uploads in either pane", async () => {
		const { api } = await mountAt(
			`${WIN}&path=%2Fetc&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.second?.onDirtyChange?.(true));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(
			expect.stringContaining("unsaved changes"),
		);
		act(() => browser.second?.onDirtyChange?.(false));
		act(() => browser.second?.onUploadingChange?.(true));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(
			expect.stringContaining("upload is still running"),
		);
		act(() => browser.second?.onUploadingChange?.(false));
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(null);
	});

	it("asks before closing a split whose second pane holds unsaved text", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.second?.onFileChange?.("/srv/notes.txt"));
		act(() => browser.second?.onDirtyChange?.(true));
		fireEvent.click(splitButton());
		expect(await screen.findByText("Discard unsaved changes?")).toBeTruthy();
		expect(screen.getByText("notes.txt")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
		expect(router.state.location.href).toContain("&split=%2Fsrv");
		expect(screen.getByTestId("pane-b")).toBeTruthy();
		fireEvent.click(splitButton());
		fireEvent.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() =>
			expect(router.state.location.href).toBe(`${WIN}&path=%2Fetc`),
		);
	});

	it("does not close a split while its second pane uploads, and says so", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.second?.onUploadingChange?.(true));
		fireEvent.click(splitButton());
		expect(
			await screen.findByText(
				"The second pane is still uploading. Wait until it is done.",
			),
		).toBeTruthy();
		expect(router.state.location.href).toContain("&split=%2Fsrv");
	});

	it("does not close a split that would start the first pane afresh while that pane uploads: it says so and changes nothing", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.props?.onDirtyChange?.(true));
		act(() => browser.props?.onUploadingChange?.(true));
		const mountOfA = screen.getByTestId("pane-a").getAttribute("data-mount");
		const before = router.state.location.href;
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		fireEvent.click(splitButton());
		expect(
			await screen.findByText(
				"The first pane is still uploading. Wait for it to finish, then close the split.",
			),
		).toBeTruthy();
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
		expect(router.state.location.href).toBe(before);
		expect(screen.getByTestId("pane-b")).toBeTruthy();
		expect(screen.getByTestId("pane-a").getAttribute("data-mount")).toBe(
			mountOfA,
		);
	});

	it("an uploading first pane does not keep the split from closing when it stays as it is", async () => {
		const { router } = await mountAt(
			`${WIN}&path=%2Fetc&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.props?.onUploadingChange?.(true));
		fireEvent.click(splitButton());
		await waitFor(() =>
			expect(router.state.location.href).toBe(`${WIN}&path=%2Fetc`),
		);
	});

	it("names both files when both panes hold unsaved text", async () => {
		await mountAt(
			`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.second?.onFileChange?.("/srv/notes.txt"));
		act(() => browser.second?.onDirtyChange?.(true));
		act(() => browser.props?.onDirtyChange?.(true));
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		fireEvent.click(splitButton());
		expect(await screen.findByText("Discard unsaved changes?")).toBeTruthy();
		expect(screen.getByText("notes.txt and hosts")).toBeTruthy();
	});

	it("split off with the second pane active while the first holds unsaved text asks once, before the address changes; Keep leaves everything as it is", async () => {
		const { router, api } = await mountAt(
			`${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`,
			windowHost(),
		);
		await screen.findByTestId("pane-b");
		act(() => browser.props?.onDirtyChange?.(true));
		const mountOfA = screen.getByTestId("pane-a").getAttribute("data-mount");
		fireEvent.pointerDown(screen.getByTestId("pane-b"));
		fireEvent.click(splitButton());
		expect(await screen.findByText("Discard unsaved changes?")).toBeTruthy();
		expect(screen.getByText("hosts")).toBeTruthy();
		// nothing has moved yet: the address still says what the panes show
		const before = `${WIN}&path=%2Fetc&file=%2Fetc%2Fhosts&split=%2Fsrv`;
		expect(router.state.location.href).toBe(before);
		fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
		expect(router.state.location.href).toBe(before);
		expect(screen.getByTestId("pane-b")).toBeTruthy();
		// Discard: the second pane's folder is the window's, and the first pane starts afresh there (it does not ask again)
		fireEvent.click(splitButton());
		fireEvent.click(
			await screen.findByRole("button", { name: "Discard changes" }),
		);
		await waitFor(() =>
			expect(router.state.location.href).toBe(`${WIN}&path=%2Fsrv`),
		);
		expect(screen.queryByTestId("pane-b")).toBeNull();
		expect(screen.getByTestId("pane-a").getAttribute("data-mount")).not.toBe(
			mountOfA,
		);
		expect(browser.props?.initialPath).toBe("/srv");
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
		// the discarded text no longer keeps the window from closing
		expect(api.setCloseGuard).toHaveBeenLastCalledWith(null);
	});
});
