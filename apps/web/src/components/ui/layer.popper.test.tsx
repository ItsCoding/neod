import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { TestWindow } from "@/test/window-harness";
import { Menu } from "./menu";
import { Tip } from "./tooltip";

// jsdom has no layout, so floating-ui cannot flip or shift anything here. What this file pins down is what
// the components hand to Radix: the window body as `collisionBoundary`, and nothing at all outside a window
// (so the classic UI keeps the Radix defaults).
const seen = vi.hoisted(() => ({
	menu: [] as unknown[],
	tip: [] as unknown[],
}));

vi.mock("@radix-ui/react-dropdown-menu", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("@radix-ui/react-dropdown-menu")>();
	const Content = forwardRef<HTMLDivElement, Record<string, unknown>>(
		(props, ref) => {
			seen.menu.push(
				"collisionBoundary" in props ? props.collisionBoundary : "absent",
			);
			return <real.Content ref={ref} {...props} />;
		},
	);
	return { ...real, Content };
});

vi.mock("@radix-ui/react-tooltip", async (importOriginal) => {
	const real = await importOriginal<typeof import("@radix-ui/react-tooltip")>();
	const Content = forwardRef<HTMLDivElement, Record<string, unknown>>(
		(props, ref) => {
			seen.tip.push(
				"collisionBoundary" in props ? props.collisionBoundary : "absent",
			);
			return <real.Content ref={ref} {...props} />;
		},
	);
	return { ...real, Content };
});

beforeEach(() => {
	mockViewport(true);
	seen.menu.length = 0;
	seen.tip.length = 0;
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
});

const items = [{ label: "Do it" }];

describe("collision boundary", () => {
	it("menus use the window body as boundary inside a window", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Menu
					label="Actions"
					trigger={<button type="button">Menu</button>}
					items={items}
				/>
			</TestWindow>,
		);
		await user.click(screen.getByRole("button", { name: "Menu" }));
		expect(seen.menu.at(-1)).toBe(screen.getByTestId("window-a-body"));
	});

	it("menus leave the Radix default outside a window", async () => {
		const user = userEvent.setup();
		render(
			<Menu
				label="Actions"
				trigger={<button type="button">Menu</button>}
				items={items}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Menu" }));
		expect(seen.menu.at(-1)).toBe("absent");
	});

	it("tooltips use the window body as boundary inside a window", async () => {
		const user = userEvent.setup();
		render(
			<TestWindow id="a">
				<Tip text="Hint">
					<button type="button">Hover me</button>
				</Tip>
			</TestWindow>,
		);
		await user.hover(screen.getByRole("button", { name: "Hover me" }));
		await waitFor(() => expect(seen.tip.length).toBeGreaterThan(0));
		expect(seen.tip.at(-1)).toBe(screen.getByTestId("window-a-body"));
	});

	it("tooltips leave the Radix default outside a window", async () => {
		const user = userEvent.setup();
		render(
			<Tip text="Hint">
				<button type="button">Hover me</button>
			</Tip>,
		);
		await user.hover(screen.getByRole("button", { name: "Hover me" }));
		await waitFor(() => expect(seen.tip.length).toBeGreaterThan(0));
		expect(seen.tip.at(-1)).toBe("absent");
	});
});
