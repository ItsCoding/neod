import { render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { useAnySheetOpen } from "@/lib/sheet-presence";
import { mockViewport } from "@/test/media";
import { Dialog } from "./dialog";
import { Menu } from "./menu";

beforeEach(() => mockViewport(false));

describe("dialogs and menus tell the phone shell that a sheet is open", () => {
	it("a dialog counts while it is open on a phone", async () => {
		const { result } = renderHook(() => useAnySheetOpen());
		const view = render(
			<Dialog open onOpenChange={() => {}} title="Rename">
				body
			</Dialog>,
		);
		expect(result.current).toBe(true);
		view.rerender(
			<Dialog open={false} onOpenChange={() => {}} title="Rename">
				body
			</Dialog>,
		);
		expect(result.current).toBe(false);
	});

	it("a dialog that closes by itself (its own button) is let go", async () => {
		const { result } = renderHook(() => useAnySheetOpen());
		render(
			<Dialog
				title="Rename"
				trigger={<button type="button">open it</button>}
				footer={null}
			>
				body
			</Dialog>,
		);
		expect(result.current).toBe(false);
		await userEvent.click(screen.getByRole("button", { name: "open it" }));
		expect(result.current).toBe(true);
		await userEvent.keyboard("{Escape}");
		expect(result.current).toBe(false);
	});

	it("on a desktop screen a dialog is no concern of a dock", () => {
		mockViewport(true);
		const { result } = renderHook(() => useAnySheetOpen());
		render(
			<Dialog open onOpenChange={() => {}} title="Rename">
				body
			</Dialog>,
		);
		expect(result.current).toBe(false);
	});

	it("a menu is a sheet on a phone: it counts while open", async () => {
		const { result } = renderHook(() => useAnySheetOpen());
		render(
			<Menu
				label="More"
				trigger={<button type="button">menu</button>}
				items={[{ label: "One" }]}
			/>,
		);
		expect(result.current).toBe(false);
		await userEvent.click(screen.getByRole("button", { name: "menu" }));
		expect(result.current).toBe(true);
		await userEvent.click(await screen.findByText("One"));
		expect(result.current).toBe(false);
	});

	it("a menu is a popover on a desktop screen: it does not count", async () => {
		mockViewport(true);
		const { result } = renderHook(() => useAnySheetOpen());
		render(
			<Menu
				label="More"
				trigger={<button type="button">menu</button>}
				items={[{ label: "One" }]}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "menu" }));
		await screen.findByText("One");
		expect(result.current).toBe(false);
	});
});
