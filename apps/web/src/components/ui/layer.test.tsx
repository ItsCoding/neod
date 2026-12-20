import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Launcher, type LauncherItem } from "@/features/desktop/Launcher";
import { mockViewport } from "@/test/media";
import { TestWindow } from "@/test/window-harness";
import { ConfirmDialog, Dialog, Sheet } from "./dialog";
import { DEFAULT_LAYER, LayerContext } from "./layer";
import { Menu } from "./menu";
import { Tip } from "./tooltip";

beforeEach(() => {
	mockViewport(true);
	// Radix popper measures with ResizeObserver, which jsdom does not have.
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
});

const layerOf = (id: string) => screen.getByTestId(`window-${id}-layer`);
const bodyOf = (id: string) => screen.getByTestId(`window-${id}-body`);

/** A page that opens a dialog (and, inside it, a nested confirm) from buttons, like real pages do. */
function Page({ name, persistent }: { name: string; persistent?: boolean }) {
	const [confirm, setConfirm] = useState(false);
	return (
		<div>
			<Dialog
				title={`${name} dialog`}
				persistent={persistent}
				trigger={<button type="button">{`Open ${name}`}</button>}
				footer={
					<button type="button" onClick={() => setConfirm(true)}>
						{`Delete ${name}`}
					</button>
				}
			>
				<input aria-label={`${name} field`} />
			</Dialog>
			<ConfirmDialog
				open={confirm}
				onOpenChange={setConfirm}
				title={`${name} confirm`}
				message="Sure?"
				onConfirm={() => {}}
			/>
			<button type="button">{`${name} page button`}</button>
		</div>
	);
}

const launcherItems: LauncherItem[] = [
	{
		id: "app:machines",
		group: "Apps",
		label: "Machines",
		icon: "server",
		run: () => {},
	},
];

function LauncherHost() {
	const [open, setOpen] = useState(true);
	return <Launcher open={open} onOpenChange={setOpen} items={launcherItems} />;
}

function Desktop({ activeId }: { activeId: "a" | "b" | null }) {
	return (
		<>
			<TestWindow id="a" active={activeId === "a"}>
				<Page name="A" />
			</TestWindow>
			<TestWindow id="b" active={activeId === "b"}>
				<Page name="B" />
			</TestWindow>
			<button type="button">Dock</button>
		</>
	);
}

describe("default layer (no provider): classic behaviour unchanged", () => {
	it("is the page-modal body layer", () => {
		expect(DEFAULT_LAYER).toMatchObject({
			container: null,
			modal: true,
			boundary: null,
		});
		expect(DEFAULT_LAYER.isActive()).toBe(true);
	});

	it("portals a dialog to the body and makes the page modal", async () => {
		const user = userEvent.setup();
		const { container } = render(<Page name="A" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		expect(container.contains(dialog)).toBe(false);
		expect(dialog.closest(".dlg-scrim")?.parentElement).toBe(document.body);
		expect(document.body.style.pointerEvents).toBe("none");
		expect(container.getAttribute("aria-hidden")).toBe("true");
	});

	it("closes on Escape and on a scrim click, but not when persistent", async () => {
		const user = userEvent.setup();
		render(<Page name="A" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();

		await user.click(screen.getByRole("button", { name: "Open A" }));
		await user.click(document.querySelector(".dlg-scrim") as HTMLElement);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps a persistent dialog open on Escape and outside clicks", async () => {
		const user = userEvent.setup();
		render(<Page name="P" persistent />);
		await user.click(screen.getByRole("button", { name: "Open P" }));
		await user.keyboard("{Escape}");
		await user.click(document.querySelector(".dlg-scrim") as HTMLElement);
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
	});

	it("works controlled and uncontrolled (defaultOpen) and reports changes", async () => {
		const user = userEvent.setup();
		const onOpenChange = vi.fn();
		render(
			<Dialog title="Open from start" defaultOpen onOpenChange={onOpenChange}>
				body
			</Dialog>,
		);
		expect(screen.getByRole("dialog")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Close" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("portals menus and tooltips to the body", async () => {
		const user = userEvent.setup();
		const { container } = render(
			<>
				<Menu
					label="Actions"
					trigger={<button type="button">Menu</button>}
					items={[{ label: "Do it" }]}
				/>
				<Tip text="Hint">
					<button type="button">Hover me</button>
				</Tip>
			</>,
		);
		await user.click(screen.getByRole("button", { name: "Menu" }));
		const item = screen.getByRole("menuitem", { name: "Do it" });
		expect(container.contains(item)).toBe(false);
		expect(
			item.closest("[data-radix-popper-content-wrapper]")?.parentElement,
		).toBe(document.body);
		await user.keyboard("{Escape}");
		await user.hover(screen.getByRole("button", { name: "Hover me" }));
		const tip = await waitFor(() => {
			const el = document.querySelector(".tip");
			if (!el) throw new Error("no tooltip yet");
			return el;
		});
		expect(
			tip.closest("[data-radix-popper-content-wrapper]")?.parentElement,
		).toBe(document.body);
	});

	it("puts the launcher (the command menu) on the body", () => {
		render(<Launcher open onOpenChange={() => {}} items={[]} />);
		expect(
			screen.getByRole("dialog", { name: "Launcher" }).closest(".dlg-scrim")
				?.parentElement,
		).toBe(document.body);
	});
});

describe("dialogs in a window layer", () => {
	it("portal into the window's layer, window-modal, not page-modal", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		const scrim = dialog.closest(".dlg-scrim") as HTMLElement;
		expect(scrim.parentElement).toBe(layerOf("a"));
		expect(layerOf("b").children).toHaveLength(0);
		// Radix modal mode would set this on the whole page.
		expect(document.body.style.pointerEvents).not.toBe("none");
		// The window body is inert; the other window and the Dock are not.
		expect(bodyOf("a").hasAttribute("inert")).toBe(true);
		expect(bodyOf("b").hasAttribute("inert")).toBe(false);
		expect(
			screen.getByRole("button", { name: "Dock" }).closest("[inert]"),
		).toBeNull();
		// The other window's dialog can still be opened.
		await user.click(screen.getByRole("button", { name: "Open B" }));
		expect(layerOf("b").querySelector(".dlg")).toBeTruthy();
	});

	it("moves focus into the dialog of the focused window and restores it on close", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		const trigger = screen.getByRole("button", { name: "Open A" });
		await user.click(trigger);
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		await waitFor(() =>
			expect(dialog.contains(document.activeElement)).toBe(true),
		);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(bodyOf("a").hasAttribute("inert")).toBe(false);
		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("does not take focus when the window that opens a dialog is not the focused one", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<Desktop activeId="a" />);
		const dock = screen.getByRole("button", { name: "Dock" });
		// B opens a dialog while A is focused (a timer or a server event, not a click in B).
		rerender(<Desktop activeId="b" />);
		await user.click(screen.getByRole("button", { name: "Open B" }));
		rerender(<Desktop activeId="a" />);
		dock.focus();
		const dialogB = screen.getByRole("dialog", { name: "B dialog" });
		expect(dialogB.contains(document.activeElement)).toBe(false);
		expect(document.activeElement).toBe(dock);
	});

	it("Escape closes only the dialog of the focused window, even if the other opened later", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		rerender(<Desktop activeId="b" />);
		await user.click(screen.getByRole("button", { name: "Open B" }));
		expect(screen.getAllByRole("dialog")).toHaveLength(2);

		// B opened last, so Radix would route Escape to B; A is the focused window.
		rerender(<Desktop activeId="a" />);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog", { name: "A dialog" })).toBeNull();
		expect(screen.getByRole("dialog", { name: "B dialog" })).toBeTruthy();

		// Nothing focused: Escape closes nothing.
		rerender(<Desktop activeId={null} />);
		await user.keyboard("{Escape}");
		expect(screen.getByRole("dialog", { name: "B dialog" })).toBeTruthy();

		rerender(<Desktop activeId="b" />);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("a click outside the dialog (another window, the Dock) does not dismiss it; the scrim does", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		await user.click(screen.getByRole("button", { name: "Dock" }));
		await user.click(screen.getByRole("button", { name: "Open B" }));
		expect(screen.getByRole("dialog", { name: "A dialog" })).toBeTruthy();
		expect(screen.getByRole("dialog", { name: "B dialog" })).toBeTruthy();
		await user.click(
			screen
				.getByRole("dialog", { name: "A dialog" })
				.closest(".dlg-scrim") as HTMLElement,
		);
		expect(screen.queryByRole("dialog", { name: "A dialog" })).toBeNull();
		expect(screen.getByRole("dialog", { name: "B dialog" })).toBeTruthy();
	});

	it("keeps a persistent dialog open on Escape and on a scrim click", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Page name="P" persistent />
			</TestWindow>,
		);
		await user.click(screen.getByRole("button", { name: "Open P" }));
		await user.keyboard("{Escape}");
		await user.click(document.querySelector(".dlg-scrim") as HTMLElement);
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("a nested confirm is on top: Escape and the trap act on it first", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		await user.click(screen.getByRole("button", { name: "Delete A" }));
		const confirm = screen.getByRole("dialog", { name: "A confirm" });
		expect(confirm.closest(".dlg-scrim")?.parentElement).toBe(layerOf("a"));
		await waitFor(() =>
			expect(confirm.contains(document.activeElement)).toBe(true),
		);
		// Tab stays in the confirm.
		await user.tab();
		await user.tab();
		await user.tab();
		expect(confirm.contains(document.activeElement)).toBe(true);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog", { name: "A confirm" })).toBeNull();
		expect(screen.getByRole("dialog", { name: "A dialog" })).toBeTruthy();
		expect(bodyOf("a").hasAttribute("inert")).toBe(true);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(bodyOf("a").hasAttribute("inert")).toBe(false);
	});

	it("wraps Tab and Shift+Tab at the dialog's edges", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		const inside = () => dialog.contains(document.activeElement);
		await waitFor(() => expect(inside()).toBe(true));
		for (let i = 0; i < 6; i++) {
			await user.tab();
			expect(inside()).toBe(true);
		}
		for (let i = 0; i < 6; i++) {
			await user.tab({ shift: true });
			expect(inside()).toBe(true);
		}
	});

	it("pulls Tab back into the dialog when focus is nowhere (window activated by a click on its inert body)", async () => {
		const user = userEvent.setup();
		render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		(document.activeElement as HTMLElement).blur();
		expect(document.activeElement).toBe(document.body);
		await user.keyboard("{Tab}");
		expect(dialog.contains(document.activeElement)).toBe(true);
	});

	it("does not touch Tab when the window is not the focused one", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<Desktop activeId="a" />);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		rerender(<Desktop activeId="b" />);
		(document.activeElement as HTMLElement).blur();
		await user.keyboard("{Tab}");
		const dialog = screen.getByRole("dialog", { name: "A dialog" });
		expect(dialog.contains(document.activeElement)).toBe(false);
	});

	it("releases the window when a dialog unmounts while still open", () => {
		const page = (shown: boolean) => (
			<TestWindow id="a">
				{shown ? (
					<Dialog title="Gone soon" defaultOpen>
						x
					</Dialog>
				) : null}
			</TestWindow>
		);
		const { rerender } = render(page(true));
		expect(bodyOf("a").hasAttribute("inert")).toBe(true);
		rerender(page(false));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(bodyOf("a").hasAttribute("inert")).toBe(false);
	});

	it("Sheet and ConfirmDialog use the layer too", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Sheet
					title="Small"
					trigger={<button type="button">Open sheet</button>}
				>
					x
				</Sheet>
				<ConfirmDialog
					title="Really?"
					message="m"
					onConfirm={() => {}}
					trigger={<button type="button">Open confirm</button>}
				/>
			</TestWindow>,
		);
		await user.click(screen.getByRole("button", { name: "Open sheet" }));
		expect(
			within(layerOf("a"))
				.getByRole("dialog", { name: "Small" })
				.getAttribute("data-size"),
		).toBe("sm");
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Open confirm" }));
		expect(
			within(layerOf("a")).getByRole("dialog", { name: "Really?" }),
		).toBeTruthy();
	});

	it("a menu opened inside a dialog does not dismiss the dialog and lands in the same layer", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Dialog title="With menu" defaultOpen>
					<Menu
						label="More"
						trigger={<button type="button">Menu</button>}
						items={[{ label: "Pick me" }]}
					/>
				</Dialog>
			</TestWindow>,
		);
		await user.click(screen.getByRole("button", { name: "Menu" }));
		const item = screen.getByRole("menuitem", { name: "Pick me" });
		expect(layerOf("a").contains(item)).toBe(true);
		await user.click(item);
		expect(screen.getByRole("dialog", { name: "With menu" })).toBeTruthy();
		// Escape closes the menu first, then the dialog.
		await user.click(screen.getByRole("button", { name: "Menu" }));
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("menuitem")).toBeNull();
		expect(screen.getByRole("dialog", { name: "With menu" })).toBeTruthy();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("menus, tooltips and the launcher in a window layer", () => {
	it("a menu portals into the layer and stays non-modal for the page", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Menu
					label="Actions"
					trigger={<button type="button">Menu</button>}
					items={[{ label: "Do it" }, { divider: true }, { label: "Other" }]}
				/>
			</TestWindow>,
		);
		await user.click(screen.getByRole("button", { name: "Menu" }));
		const item = screen.getByRole("menuitem", { name: "Do it" });
		expect(layerOf("a").contains(item)).toBe(true);
		expect(
			item.closest("[data-radix-popper-content-wrapper]")?.parentElement,
		).toBe(layerOf("a"));
		expect(document.body.style.pointerEvents).not.toBe("none");
		// A click elsewhere (another window, the Dock) still dismisses a menu.
		await user.click(document.body);
		expect(screen.queryByRole("menuitem")).toBeNull();
	});

	it("a tooltip portals into the layer", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Tip text="Hint">
					<button type="button">Hover me</button>
				</Tip>
			</TestWindow>,
		);
		await user.hover(screen.getByRole("button", { name: "Hover me" }));
		const tip = await waitFor(() => {
			const el = layerOf("a").querySelector(".tip");
			if (!el) throw new Error("no tooltip yet");
			return el;
		});
		expect(
			tip.closest("[data-radix-popper-content-wrapper]")?.parentElement,
		).toBe(layerOf("a"));
	});

	it("the launcher opened from a window is not trapped in its layer (it is the shell's), and Escape closes it", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<LauncherHost />
			</TestWindow>,
		);
		const dialog = screen.getByRole("dialog", { name: "Launcher" });
		expect(dialog.closest(".dlg-scrim")?.parentElement).toBe(document.body);
		expect(layerOf("a").contains(dialog)).toBe(false);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("a provider can opt back into modal mode", async () => {
		const user = userEvent.setup();
		const host = document.createElement("div");
		document.body.append(host);
		render(
			<LayerContext.Provider value={{ ...DEFAULT_LAYER, container: host }}>
				<Page name="A" />
			</LayerContext.Provider>,
		);
		await user.click(screen.getByRole("button", { name: "Open A" }));
		expect(host.querySelector(".dlg")).toBeTruthy();
		expect(document.body.style.pointerEvents).toBe("none");
		host.remove();
	});
});

describe("the layer's CSS", () => {
	// Vitest stubs CSS imports (even `?raw`), so read the file itself.
	const css = readFileSync(
		resolve(__dirname, "../../styles/components.css"),
		"utf8",
	);
	const rule = (selector: string) =>
		css.split("\n").find((line) => line.startsWith(`${selector} {`)) ?? "";

	it("clips and contains the window's overlays", () => {
		const layerRule = rule(".layer-root");
		// `contain: layout paint` is what turns the layer into the containing block of the fixed scrim/menu/tip.
		expect(layerRule).toContain("contain: layout paint");
		expect(layerRule).toContain("overflow: hidden");
		expect(layerRule).toContain("position: absolute");
		// An empty layer never blocks its window.
		expect(layerRule).toContain("pointer-events: none");
		expect(rule(".layer-root > *")).toContain("pointer-events: auto");
	});

	it("keeps the window body below the layer", () => {
		expect(rule(".layer-body")).toContain("isolation: isolate");
	});

	it("caps dialog and menu sizes by the layer instead of the viewport", () => {
		expect(rule(".layer-root .dlg")).toContain("max-height: 100%");
		expect(rule(".layer-root .dlg-scrim")).toContain("minmax(0, 1fr)");
		expect(rule(".layer-root .menu")).toContain("available-height");
	});
});
