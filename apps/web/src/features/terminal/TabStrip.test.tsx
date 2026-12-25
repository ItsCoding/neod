import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { hasTerminalCommand, runTerminalCommand } from "./commands";
import { TabStrip } from "./TabStrip";
import { DEVICE, PHONE, session } from "./test-socket";

const mocks = vi.hoisted(() => ({ rename: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: { sessions: { rename: { mutate: mocks.rename } } },
	},
}));

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";
const C = "cccccccccc";
const SESSIONS = [
	session({ id: A, name: "alpha" }),
	session({ id: B, name: "beta" }),
	session({ id: C, name: "gamma" }),
];

function renderStrip(over: Partial<ComponentProps<typeof TabStrip>> = {}) {
	const props = {
		currentId: A,
		tabs: [A, B, C],
		sessions: SESSIONS,
		device: DEVICE,
		onOpen: vi.fn(),
		onClose: vi.fn(),
		onKill: vi.fn(),
		onReorder: vi.fn(),
		...over,
	} satisfies ComponentProps<typeof TabStrip>;
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<TabStrip {...props} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return props;
}

const tab = (name: string) =>
	screen.getByRole("tab", { name: new RegExp(name) });
const menuItems = () =>
	screen.getAllByRole("menuitem").map((item) => item.textContent);

describe("TabStrip keyboard", () => {
	beforeEach(() => {
		mocks.rename.mockReset().mockResolvedValue({});
	});

	it("is one tab stop on the open session; arrows move between the tabs", async () => {
		renderStrip({ currentId: B });
		expect(
			screen.getAllByRole("tab").map((t) => t.getAttribute("tabindex")),
		).toEqual(["-1", "0", "-1"]);
		tab("beta").focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(tab("gamma"));
		expect(tab("gamma").getAttribute("tabindex")).toBe("0");
		await userEvent.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(tab("alpha"));
		await userEvent.keyboard("{End}");
		expect(document.activeElement).toBe(tab("gamma"));
	});

	it("opens with Enter and closes with Delete", async () => {
		const props = renderStrip();
		tab("beta").focus();
		await userEvent.keyboard("{Enter}");
		expect(props.onOpen).toHaveBeenCalledWith(B);
		await userEvent.keyboard("{Delete}");
		expect(props.onClose).toHaveBeenCalledWith(B);
		expect(props.onKill).not.toHaveBeenCalled();
	});

	it("names a tab in full under the pointer, however short the chip cuts it", () => {
		renderStrip();
		expect(tab("beta").getAttribute("title")).toBe("beta");
	});

	it("has a first tab stop when no session is open", () => {
		renderStrip({ currentId: "" });
		expect(
			screen.getAllByRole("tab").map((t) => t.getAttribute("tabindex")),
		).toEqual(["0", "-1", "-1"]);
	});
});

describe("TabStrip rename", () => {
	beforeEach(() => {
		mocks.rename.mockReset().mockResolvedValue({});
	});

	const input = () => screen.getByRole("textbox", { name: "Session name" });

	it("renames in place with F2 and Enter", async () => {
		renderStrip();
		tab("beta").focus();
		await userEvent.keyboard("{F2}");
		expect(input()).toHaveProperty("value", "beta");
		await userEvent.clear(input());
		await userEvent.type(input(), "  build {Enter}");
		expect(mocks.rename).toHaveBeenCalledWith({ id: B, name: "build" });
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(document.activeElement).toBe(tab("beta"));
	});

	it("starts on a double click and is cancelled by Escape or by leaving", async () => {
		renderStrip();
		await userEvent.dblClick(tab("alpha"));
		await userEvent.type(input(), "x{Escape}");
		expect(screen.queryByRole("textbox")).toBeNull();
		await userEvent.dblClick(tab("alpha"));
		fireEvent.blur(input());
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(mocks.rename).not.toHaveBeenCalled();
	});

	it("keeps the field open for a name the rules refuse", async () => {
		renderStrip();
		tab("alpha").focus();
		await userEvent.keyboard("{F2}");
		await userEvent.clear(input());
		await userEvent.keyboard("{Enter}");
		expect(input()).toBeTruthy();
		expect(screen.getByText("Give the session a name.")).toBeTruthy();
		expect(mocks.rename).not.toHaveBeenCalled();
	});

	it("says why the server refused", async () => {
		mocks.rename.mockRejectedValue(new Error("the session is gone"));
		renderStrip();
		tab("alpha").focus();
		await userEvent.keyboard("{F2}");
		await userEvent.type(input(), "2{Enter}");
		expect(await screen.findByText("the session is gone")).toBeTruthy();
	});
});

describe("TabStrip menu", () => {
	const open = (name: string) => fireEvent.contextMenu(tab(name));

	it("has rename, close and kill without a window manager", () => {
		renderStrip();
		open("beta");
		expect(menuItems()).toEqual([
			"Rename…or double-click the tabF2",
			"Close tabThe session keeps running",
			"Kill session…Asks first",
		]);
	});

	it("has the entries of the sessions list too, for the page to carry out", async () => {
		const onAction = vi.fn();
		renderStrip({ onAction });
		open("beta");
		expect(menuItems()).toEqual(
			[
				"Rename…or double-click the tab",
				"Close tabThe session keeps running",
				"Detach",
				"Kill session…Asks first",
			].map((text, i) => (i === 0 ? `${text}F2` : text)),
		);
		await userEvent.click(screen.getByRole("menuitem", { name: "Detach" }));
		expect(onAction).toHaveBeenCalledWith("detach", SESSIONS[1]);
	});

	it("titles an unnamed tab by what runs there", () => {
		renderStrip({
			sessions: [
				session({
					id: A,
					name: "Session aaaa",
					named: false,
					paneCommand: "npm",
					cwd: "/home/user/site/web",
					repo: "site",
				}),
			],
			tabs: [A],
		});
		expect(screen.getByRole("tab").textContent).toBe("npm · site");
		expect(
			screen.getByRole("button", { name: "Close npm · site" }),
		).toBeTruthy();
	});

	it("leaves a name as it was when the field is closed unchanged, whatever runs meanwhile", async () => {
		renderStrip();
		tab("alpha").focus();
		await userEvent.keyboard("{F2}{Enter}");
		expect(mocks.rename).not.toHaveBeenCalled();
	});

	it("moves a tab to a new window or to another one", async () => {
		const moves = {
			targets: [{ name: "w1", number: 2 }],
			toNewWindow: vi.fn(() => true),
			toWindow: vi.fn(() => true),
			begin: vi.fn(() => null),
			end: vi.fn(),
			drop: vi.fn(),
		};
		renderStrip({ moves });
		open("beta");
		await userEvent.click(
			screen.getByRole("menuitem", { name: /^Move to new window(?! on)/ }),
		);
		expect(moves.toNewWindow).toHaveBeenLastCalledWith(B, undefined);
		open("beta");
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Move to new window on the right" }),
		);
		expect(moves.toNewWindow).toHaveBeenLastCalledWith(B, "right");
		open("gamma");
		await userEvent.click(
			screen.getByRole("menuitem", { name: "Move to Window 2" }),
		);
		expect(moves.toWindow).toHaveBeenCalledWith(C, moves.targets[0]);
	});

	// Safari and Firefox on macOS give a button no focus on a click, so the menu would hand it back to the terminal of the
	// window the tab has just left, and that window would come in front of the new one.
	it("gives the focus back to nothing after a tab was moved away, and as usual after anything else", async () => {
		const moves = {
			targets: [],
			toNewWindow: vi.fn(() => true),
			toWindow: vi.fn(() => true),
			begin: vi.fn(() => null),
			end: vi.fn(),
			drop: vi.fn(),
		};
		renderStrip({ moves });
		const elsewhere = document.body.appendChild(
			document.createElement("input"),
		);
		const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
		elsewhere.focus();
		open("beta");
		await userEvent.click(
			screen.getByRole("menuitem", { name: /^Move to new window(?! on)/ }),
		);
		await settled();
		expect(document.activeElement).not.toBe(elsewhere);
		elsewhere.focus();
		open("beta");
		await userEvent.click(screen.getByRole("menuitem", { name: /^Close tab/ }));
		await settled();
		expect(document.activeElement).toBe(elsewhere);
		elsewhere.remove();
	});

	it("closes and kills through the page's own questions", async () => {
		const props = renderStrip();
		open("beta");
		await userEvent.click(screen.getByRole("menuitem", { name: /^Close tab/ }));
		expect(props.onClose).toHaveBeenCalledWith(B);
		open("beta");
		await userEvent.click(
			screen.getByRole("menuitem", { name: /^Kill session/ }),
		);
		expect(props.onKill).toHaveBeenCalledWith(B);
	});

	it("renames from the menu", async () => {
		renderStrip();
		open("gamma");
		await userEvent.click(screen.getByRole("menuitem", { name: /^Rename/ }));
		const field = await screen.findByRole("textbox", { name: "Session name" });
		expect(document.activeElement).toBe(field);
	});

	it("does not offer to kill what another device controls, nor an ended session", () => {
		renderStrip({
			sessions: [
				session({
					id: A,
					name: "alpha",
					controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
				}),
				session({ id: B, name: "beta", state: "ended" }),
			],
			tabs: [A, B],
		});
		open("alpha");
		const kill = screen.getByRole("menuitem", { name: /^Kill session/ });
		expect(kill.getAttribute("aria-disabled")).toBe("true");
		fireEvent.keyDown(kill, { key: "Escape" });
		open("beta");
		expect(
			screen.queryByRole("menuitem", { name: /^Kill session/ }),
		).toBeNull();
	});

	it("opens from the keyboard", async () => {
		renderStrip();
		tab("beta").focus();
		await userEvent.keyboard("{Shift>}{F10}{/Shift}");
		expect(screen.getByRole("menu")).toBeTruthy();
	});
});

describe("TabStrip reorder", () => {
	/** A title bar 600 px wide with three chips of 100 px, 4 px apart, from x = 0. */
	const layOut = () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
			function (this: Element) {
				const chip = this.closest(".trm-tab");
				if (!chip) return new DOMRect(0, 0, 600, 38);
				const i = [...document.querySelectorAll(".trm-tab")].indexOf(chip);
				return new DOMRect(i * 104, 6, 100, 26);
			},
		);
	};
	const press = (name: string, x: number) =>
		fireEvent.pointerDown(tab(name), {
			button: 0,
			pointerId: 1,
			pointerType: "mouse",
			clientX: x,
			clientY: 19,
		});
	const move = (name: string, x: number, y = 19) =>
		fireEvent.pointerMove(tab(name), {
			pointerId: 1,
			clientX: x,
			clientY: y,
		});
	const release = (name: string) => {
		fireEvent.pointerUp(tab(name), { pointerId: 1 });
		fireEvent.click(tab(name), { detail: 1 });
	};
	const chip = (name: string) => tab(name).closest<HTMLElement>(".trm-tab");

	beforeEach(() => {
		vi.restoreAllMocks();
		layOut();
	});

	it("moves a tab past the others, which slide aside, and opens nothing", () => {
		const props = renderStrip();
		press("alpha", 50);
		move("alpha", 270);
		expect(chip("alpha")?.style.transform).toBe("translateX(220px)");
		expect(chip("beta")?.style.transform).toBe("translateX(-104px)");
		expect(chip("gamma")?.style.transform).toBe("translateX(-104px)");
		release("alpha");
		expect(props.onReorder).toHaveBeenCalledWith(A, null);
		expect(props.onOpen).not.toHaveBeenCalled();
		expect(chip("beta")?.style.transform).toBe("");
	});

	it("drops a tab before the one it was dragged onto", () => {
		const props = renderStrip();
		press("gamma", 258);
		move("gamma", 100);
		release("gamma");
		expect(props.onReorder).toHaveBeenCalledWith(C, B);
	});

	it("is a click below 4 px", () => {
		const props = renderStrip();
		press("beta", 150);
		move("beta", 153);
		release("beta");
		expect(props.onReorder).not.toHaveBeenCalled();
		expect(props.onOpen).toHaveBeenCalledWith(B);
	});

	// A second button gives no pointerdown of its own: it shows in `buttons` of the next move.
	it("is taken back by a second mouse button", () => {
		const props = renderStrip();
		press("alpha", 50);
		move("alpha", 270);
		fireEvent.pointerMove(tab("alpha"), {
			pointerId: 1,
			clientX: 272,
			clientY: 19,
			buttons: 3,
		});
		expect(chip("alpha")?.style.transform).toBe("");
		release("alpha");
		expect(props.onReorder).not.toHaveBeenCalled();
		expect(props.onOpen).not.toHaveBeenCalled();
	});

	it("puts everything back on Escape", () => {
		const props = renderStrip();
		press("alpha", 50);
		move("alpha", 270);
		fireEvent.keyDown(window, { key: "Escape" });
		expect(chip("alpha")?.style.transform).toBe("");
		release("alpha");
		expect(props.onReorder).not.toHaveBeenCalled();
		expect(props.onOpen).not.toHaveBeenCalled();
	});

	it("changes nothing when let go away from the title bar", () => {
		const props = renderStrip();
		press("alpha", 50);
		move("alpha", 270, 300);
		expect(chip("alpha")?.style.transform).toBe("");
		release("alpha");
		expect(props.onReorder).not.toHaveBeenCalled();
	});

	it("keeps the strip from scrolling under a finger that holds a tab, and only then", () => {
		vi.useFakeTimers();
		try {
			renderStrip();
			const scrolls = () => fireEvent.touchMove(tab("alpha"));
			fireEvent.pointerDown(tab("alpha"), {
				button: 0,
				pointerId: 3,
				pointerType: "touch",
				clientX: 50,
				clientY: 19,
			});
			// `fireEvent` answers false when a listener called preventDefault
			expect(scrolls()).toBe(true);
			vi.advanceTimersByTime(300);
			expect(scrolls()).toBe(false);
			fireEvent.pointerUp(tab("alpha"), { pointerId: 3 });
			expect(scrolls()).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("starts on touch only after a press is held", () => {
		vi.useFakeTimers();
		try {
			const props = renderStrip();
			const touch = (x: number) => ({
				button: 0,
				pointerId: 2,
				pointerType: "touch",
				clientX: x,
				clientY: 19,
			});
			// a swipe at once scrolls the strip
			fireEvent.pointerDown(tab("alpha"), touch(50));
			fireEvent.pointerMove(tab("alpha"), touch(270));
			fireEvent.pointerUp(tab("alpha"), touch(270));
			expect(props.onReorder).not.toHaveBeenCalled();
			fireEvent.pointerDown(tab("alpha"), touch(50));
			vi.advanceTimersByTime(300);
			fireEvent.pointerMove(tab("alpha"), touch(270));
			fireEvent.pointerUp(tab("alpha"), touch(270));
			expect(props.onReorder).toHaveBeenCalledWith(A, null);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("TabStrip window", () => {
	it("says which window it is, and shows the + it is given right of the tabs", () => {
		renderStrip({
			windowNumber: 2,
			newTab: <button type="button">New session</button>,
		});
		expect(screen.getByText("Window 2")).toBeTruthy();
		const bar = screen.getByRole("tablist").parentElement as HTMLElement;
		expect(
			within(bar).getByRole("button", { name: "New session" }),
		).toBeTruthy();
		expect(within(bar).queryByRole("link")).toBeNull();
	});

	const keys = (over: Partial<ComponentProps<typeof TabStrip>> = {}) =>
		renderStrip({ currentId: B, commandWindow: "main", ...over });

	it("takes the keyboard commands of its window: next, previous, move and close", () => {
		const props = keys();
		runTerminalCommand("main", "next");
		expect(props.onOpen).toHaveBeenLastCalledWith(C);
		runTerminalCommand("main", "previous");
		expect(props.onOpen).toHaveBeenLastCalledWith(A);
		runTerminalCommand("main", "move-left");
		expect(props.onReorder).toHaveBeenLastCalledWith(B, A);
		runTerminalCommand("main", "move-right");
		expect(props.onReorder).toHaveBeenLastCalledWith(B, null);
		runTerminalCommand("main", "close");
		expect(props.onClose).toHaveBeenCalledWith(B);
		// no windows to move to: the key stays with the terminal
		expect(hasTerminalCommand("main", "undock")).toBe(false);
		expect(hasTerminalCommand("w9", "next")).toBe(false);
	});

	it("wraps at the ends, and with no tab in front opens the first or the last", () => {
		const props = keys({ currentId: C });
		runTerminalCommand("main", "next");
		expect(props.onOpen).toHaveBeenLastCalledWith(A);
		cleanup();
		const start = keys({ currentId: "" });
		runTerminalCommand("main", "previous");
		expect(start.onOpen).toHaveBeenLastCalledWith(C);
		expect(hasTerminalCommand("main", "close")).toBe(false);
	});
});

describe("TabStrip colours", () => {
	const chip = (name: string) => tab(name).closest(".trm-tab") as HTMLElement;
	const colours: Record<string, "teal" | "#a1b2c3"> = {
		host: "teal",
		web01: "#a1b2c3",
	};
	const silent = { state: "silent" as const, retrySeconds: 30 };

	it("marks a tab with its target's colour, whatever kind it is, and leaves its icon and name alone", () => {
		renderStrip({
			sessions: [
				session({ id: A, name: "alpha", target: "host" }),
				session({ id: B, name: "beta", target: "web01" }),
				session({ id: C, name: "gamma", target: "srv-00000001" }),
			],
			colourOf: (target) => colours[target],
		});
		expect(chip("alpha").hasAttribute("data-colour")).toBe(true);
		expect(chip("alpha").style.getPropertyValue("--c-light")).toBe("#0d9488");
		expect(chip("beta").style.getPropertyValue("--c-dark")).toBe("#a1b2c3");
		expect(chip("gamma").hasAttribute("data-colour")).toBe(false);
		expect(tab("alpha").querySelector("[data-colour]")).toBeNull();
	});

	it("keeps the colour of a target that does not answer and shows a triangle in the dot's place", () => {
		renderStrip({
			sessions: [
				session({ id: A, name: "alpha", answering: silent }),
				session({
					id: B,
					name: "beta",
					answering: { state: "slow", seconds: 9 },
				}),
			],
			tabs: [A, B],
			colourOf: () => "teal",
		});
		expect(chip("alpha").hasAttribute("data-colour")).toBe(true);
		expect(tab("alpha").querySelector(".trm-silent")?.textContent).toBe(
			"Not responding",
		);
		expect(tab("alpha").querySelector(".trm-dot")).toBeNull();
		// slow is not silent
		expect(tab("beta").querySelector(".trm-silent")).toBeNull();
		expect(tab("beta").querySelector(".trm-dot")).not.toBeNull();
	});

	it("without a colour has no border, and a silent target still has the triangle for its dot", () => {
		renderStrip({
			sessions: [session({ id: A, name: "alpha", answering: silent })],
			tabs: [A],
		});
		expect(chip("alpha").hasAttribute("data-colour")).toBe(false);
		expect(chip("alpha").getAttribute("style") ?? "").toBe("");
		expect(tab("alpha").querySelector(".trm-silent")).not.toBeNull();
		expect(tab("alpha").querySelector(".trm-dot")).toBeNull();
	});

	it("draws the border all round, 2 px and tinted on the open tab, and the focus ring outside it", () => {
		const css = readFileSync(resolve(__dirname, "terminal.css"), "utf8");
		const rule = (selector: string) =>
			css.slice(css.indexOf(`${selector} {`)).split("}")[0] ?? "";
		expect(rule(".trm-tabs .trm-tab[data-colour]")).toContain(
			"box-shadow: inset 0 0 0 1px var(--bx)",
		);
		const open = rule(".trm-tabs .trm-tab[data-colour].is-active");
		expect(open).toContain("box-shadow: inset 0 0 0 2px var(--bx)");
		expect(open).toContain("var(--bx) 10%");
		const focus = rule(
			".trm-tabs .trm-tab[data-colour]:has(.trm-tab-b:focus-visible)",
		);
		expect(focus).toContain("outline: 2px solid var(--accent)");
		expect(focus).toContain("outline-offset: 1px");
		// never on text
		expect(css).not.toMatch(/[\s;{]color: var\(--bx\)/);
	});
});
