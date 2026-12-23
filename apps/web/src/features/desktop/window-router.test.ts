import { describe, expect, it, vi } from "vitest";
import { appKeyOf } from "@/features/native/nav-model";
import { linkClickTarget } from "./link-catcher";
import { createWindowRouter, decideNavigation } from "./window-router";

/**
 * The window of each page as the row says it (one window per detail), whichever apps the registry has moved to one window
 * per app by now: these tests are about the blocker's rule, not about which apps are native.
 */
const rowKey = (href: string) => appKeyOf(href, "desktop", () => false);
const decide = (
	currentHref: string,
	nextHref: string,
	action: Parameters<typeof decideNavigation>[2],
	keyOf: (href: string) => string | null = rowKey,
) => decideNavigation(currentHref, nextHref, action, keyOf);

const open = (href: string) => ({ allow: false, open: href });
const refuse = { allow: false, open: null };

describe("decideNavigation (the blocker of a window)", () => {
	it("stays in the window for the same key", () => {
		expect(
			decide("/machines/web01", "/machines/web01/console", "PUSH"),
		).toEqual({ allow: true });
		expect(decide("/docker", "/docker/images?pull=1", "PUSH")).toEqual({
			allow: true,
		});
		expect(decide("/settings/security", "/settings/network", "PUSH")).toEqual({
			allow: true,
		});
		expect(
			decide("/terminal/abc", "/terminal/abc?history=true", "PUSH"),
		).toEqual({ allow: true });
	});

	it("opens another window on a PUSH to another key", () => {
		expect(decide("/machines", "/machines/web01", "PUSH")).toEqual(
			open("/machines/web01"),
		);
		expect(decide("/machines/web01", "/machines", "PUSH")).toEqual(
			open("/machines"),
		);
		expect(decide("/docker", "/docker/blog", "PUSH")).toEqual(
			open("/docker/blog"),
		);
		expect(
			decide("/terminal/sessions", "/terminal/abc?instance=w1", "PUSH"),
		).toEqual(open("/terminal/abc?instance=w1"));
	});

	it("keeps the sessions of the native Terminal in its one window, and another app's window is still another window", () => {
		// Terminal sessions are tabs of the one Terminal window (native): the sessions list to a session stays in the window.
		expect(
			decideNavigation("/terminal/sessions", "/terminal/abc", "PUSH"),
		).toEqual({ allow: true });
		// Another app's window is still another window.
		expect(decideNavigation("/docker/blog", "/terminal/abc", "PUSH")).toEqual(
			open("/terminal/abc"),
		);
	});

	it("lets a REPLACE to another key through: it is a redirect, the host re-keys from the settled location", () => {
		expect(decide("/terminal", "/terminal/abc", "REPLACE")).toEqual({
			allow: true,
		});
		expect(decide("/settings", "/settings/security", "REPLACE")).toEqual({
			allow: true,
		});
	});

	it("a REPLACE into another app opens that app's window instead of re-keying this one; a REPLACE to a non-page is refused", () => {
		expect(decide("/settings/security", "/docker/blog", "REPLACE")).toEqual(
			open("/docker/blog"),
		);
		expect(decide("/settings/security", "/nowhere", "REPLACE")).toEqual(refuse);
		expect(decide("/settings/security", "/login", "REPLACE")).toEqual(refuse);
	});

	it("a wizard hands over on a PUSH to another key, and stays for its own steps", () => {
		expect(decide("/docker/new", "/docker/blog", "PUSH")).toEqual(
			open("/docker/blog"),
		);
		expect(decide("/docker/new", "/docker", "PUSH")).toEqual(open("/docker"));
		expect(decide("/docker/new", "/docker/new?step=2", "PUSH")).toEqual({
			allow: true,
		});
		// The Machines wizard is a screen of the Machines window: leaving it does not close that window.
		expect(decide("/machines/new", "/machines/web01", "PUSH")).toEqual(
			open("/machines/web01"),
		);
		expect(decide("/machines/new", "/machines/new?source=iso", "PUSH")).toEqual(
			{ allow: true },
		);
		// A list page is not a wizard.
		expect(decide("/machines", "/machines/web01", "PUSH")).toEqual(
			open("/machines/web01"),
		);
	});

	it("refuses targets that are not pages and history steps to another window", () => {
		expect(decide("/machines", "/login", "PUSH")).toEqual(refuse);
		expect(decide("/machines", "/desktop", "PUSH")).toEqual(refuse);
		expect(decide("/machines", "/nowhere", "PUSH")).toEqual(refuse);
		expect(decide("/machines/web01", "/machines", "BACK")).toEqual(refuse);
		expect(decide("/machines/web01", "/machines/web01/logs", "BACK")).toEqual({
			allow: true,
		});
	});

	it("a window that is not on a page yet may go anywhere", () => {
		expect(decide("/nowhere", "/machines", "PUSH")).toEqual({
			allow: true,
		});
	});
});

describe("createWindowRouter", () => {
	it("blocks a cross-key PUSH and calls the port; the window stays where it was (a wizard is a screen of its app's window, it does not close)", async () => {
		const port = { open: vi.fn(() => true) };
		const { router, release } = createWindowRouter("/docker/new", port, {
			keyOf: rowKey,
		});
		router.history.push("/docker/blog");
		await vi.waitFor(() => expect(port.open).toHaveBeenCalled());
		expect(port.open).toHaveBeenCalledWith("/docker/blog");
		// The window stayed where it was.
		expect(router.history.location.href).toBe("/docker/new");
		release();
	});

	it("keeps the window as it is when the other window could not be opened", async () => {
		const port = { open: vi.fn(() => false) };
		const { router } = createWindowRouter("/docker/new", port, {
			keyOf: rowKey,
		});
		router.history.push("/docker/blog");
		await vi.waitFor(() => expect(port.open).toHaveBeenCalled());
		expect(router.history.location.href).toBe("/docker/new");
	});

	it("navigates freely inside the key, and again after release and block", async () => {
		const port = { open: vi.fn(() => true) };
		const { router, release, block } = createWindowRouter("/docker", port);
		router.history.push("/docker/images");
		await vi.waitFor(() =>
			expect(router.history.location.href).toBe("/docker/images"),
		);
		expect(port.open).not.toHaveBeenCalled();
		// StrictMode cleans up and sets up again: the blocker must be back.
		release();
		block();
		router.history.push("/notes");
		await vi.waitFor(() => expect(port.open).toHaveBeenCalledWith("/notes"));
	});
});

describe("linkClickTarget", () => {
	const origin = "http://neo.test";
	function click(
		html: string,
		init: Partial<{
			button: number;
			metaKey: boolean;
			ctrlKey: boolean;
			shiftKey: boolean;
			altKey: boolean;
			defaultPrevented: boolean;
		}> = {},
	) {
		const host = document.createElement("div");
		host.innerHTML = html;
		const inner = host.querySelector("[data-hit]") as Element;
		return linkClickTarget(
			{
				button: 0,
				metaKey: false,
				ctrlKey: false,
				shiftKey: false,
				altKey: false,
				defaultPrevented: false,
				target: inner,
				...init,
			},
			origin,
		);
	}

	it("takes a plain same-origin link, also when the click lands on an element inside it", () => {
		expect(click('<a href="/machines/web01"><b data-hit>x</b></a>')).toBe(
			"/machines/web01",
		);
		expect(click('<a data-hit href="/docker/images?pull=1#top">x</a>')).toBe(
			"/docker/images?pull=1#top",
		);
		expect(click('<a data-hit href="http://neo.test/settings">x</a>')).toBe(
			"/settings",
		);
	});

	it("leaves everything else to the browser", () => {
		const a = (attrs: string) => `<a data-hit ${attrs}>x</a>`;
		expect(click(a('href="/machines" target="_blank"'))).toBeNull();
		expect(click(a('href="/machines" download'))).toBeNull();
		expect(click(a('href="https://elsewhere.test/x"'))).toBeNull();
		expect(click(a('href="//elsewhere.test/x"'))).toBeNull();
		expect(click(a('href="#section"'))).toBeNull();
		expect(click(a('href="mailto:a@b.c"'))).toBeNull();
		expect(click(a('href="/download/vm.iso"'))).toBeNull();
		expect(click(a('href="/ws/console/x"'))).toBeNull();
		expect(click(a('href="/trpc/x"'))).toBeNull();
		expect(click("<span data-hit>no link</span>")).toBeNull();
		expect(click(a('href="/machines"'), { metaKey: true })).toBeNull();
		expect(click(a('href="/machines"'), { ctrlKey: true })).toBeNull();
		expect(click(a('href="/machines"'), { shiftKey: true })).toBeNull();
		expect(click(a('href="/machines"'), { button: 1 })).toBeNull();
		expect(click(a('href="/machines"'), { defaultPrevented: true })).toBeNull();
	});

	it("takes target=_self", () => {
		expect(click('<a data-hit href="/home" target="_self">x</a>')).toBe(
			"/home",
		);
	});
});

describe("decideNavigation with app keys (a native app is one window)", () => {
	// Machines is native here: the table of the real app records still has it as not native yet.
	const keyOf = (href: string) =>
		appKeyOf(href, "desktop", (app) => app === "machines");

	it("a PUSH inside the app stays in the window, whatever the screen", () => {
		expect(decide("/machines", "/machines/web01", "PUSH", keyOf)).toEqual({
			allow: true,
		});
		expect(decide("/machines/web01", "/machines/new", "PUSH", keyOf)).toEqual({
			allow: true,
		});
		expect(
			decide("/machines/web01/screen", "/machines", "PUSH", keyOf),
		).toEqual({ allow: true });
	});

	it("a REPLACE inside the app is allowed", () => {
		expect(decide("/machines/web01", "/machines", "REPLACE", keyOf)).toEqual({
			allow: true,
		});
	});

	it("a PUSH into another native or non-native app opens that href in its own window", () => {
		expect(decide("/machines/web01", "/docker/blog", "PUSH", keyOf)).toEqual(
			open("/docker/blog"),
		);
		expect(decide("/machines/web01", "/home", "PUSH", keyOf)).toEqual(
			open("/home"),
		);
		// ... and a REPLACE into another app is treated like a PUSH
		expect(decide("/machines/web01", "/docker", "REPLACE", keyOf)).toEqual(
			open("/docker"),
		);
	});

	it("a wizard of a native app is a screen of the window: leaving it never closes the window", () => {
		expect(decide("/machines/new", "/machines/web01", "PUSH", keyOf)).toEqual({
			allow: true,
		});
	});

	it("non-native apps keep every rule of the table above", () => {
		expect(decide("/docker", "/docker/blog", "PUSH", keyOf)).toEqual(
			open("/docker/blog"),
		);
	});
});

describe("createWindowRouter with app keys", () => {
	it("keeps a PUSH to another screen of a native app in the window", async () => {
		const port = { open: vi.fn(() => true) };
		const { router, release } = createWindowRouter("/machines", port, {
			keyOf: (href) => appKeyOf(href, "desktop", (app) => app === "machines"),
		});
		router.history.push("/machines/web01");
		await vi.waitFor(() =>
			expect(router.history.location.href).toBe("/machines/web01"),
		);
		expect(port.open).not.toHaveBeenCalled();
		release();
	});
});
