import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/lib/theme";
import { mockViewport } from "@/test/media";
import { NavBar, type NavBarProps } from "./NavBar";
import type { ScreenAction } from "./ScreenChrome";

beforeEach(() => mockViewport(false));

const action = (
	id: string,
	over: Partial<ScreenAction> = {},
): ScreenAction => ({
	id,
	label: `Action ${id}`,
	icon: "plus",
	...over,
});

function renderBar(over: Partial<NavBarProps> = {}) {
	const props: NavBarProps = {
		backLabel: "Machines",
		onBack: vi.fn(),
		title: "web01",
		titleVisible: true,
		actions: [],
		onAction: vi.fn(),
		...over,
	};
	render(
		<ThemeProvider>
			<NavBar {...props} />
		</ThemeProvider>,
	);
	return props;
}

describe("NavBar", () => {
	it("the back button is labelled with the parent's title and goes back", async () => {
		const props = renderBar();
		const back = screen.getByRole("button", { name: "Back to Machines" });
		expect(within(back).getByText("Machines")).toBeTruthy();
		await userEvent.click(back);
		expect(props.onBack).toHaveBeenCalledOnce();
	});

	it("an action with a count shows the number on it and keeps its name", () => {
		renderBar({
			actions: [
				{
					id: "attention",
					label: "2 items need attention",
					icon: "alert-triangle",
					count: 2,
				},
			],
		});
		const counter = screen.getByRole("button", {
			name: "2 items need attention",
		});
		expect(counter.querySelector("b")?.textContent).toBe("2");
	});

	it("a root has no back button", () => {
		renderBar({ backLabel: null });
		expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
	});

	it("shows the centred title only while it is visible", () => {
		const { rerender } = render(
			<ThemeProvider>
				<NavBar
					backLabel={null}
					onBack={vi.fn()}
					title="Docker"
					titleVisible={false}
					actions={[]}
					onAction={vi.fn()}
				/>
			</ThemeProvider>,
		);
		const title = screen.getByText("Docker");
		expect(title.getAttribute("aria-hidden")).toBe("true");
		expect(title.getAttribute("data-shown")).toBe("false");
		rerender(
			<ThemeProvider>
				<NavBar
					backLabel={null}
					onBack={vi.fn()}
					title="Docker"
					titleVisible
					actions={[]}
					onAction={vi.fn()}
				/>
			</ThemeProvider>,
		);
		expect(screen.getByText("Docker").getAttribute("aria-hidden")).toBe(
			"false",
		);
	});

	it("up to three actions are icon buttons that run the action", async () => {
		const props = renderBar({
			actions: [action("a"), action("b"), action("c")],
		});
		for (const id of ["a", "b", "c"])
			expect(screen.getByRole("button", { name: `Action ${id}` })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "More" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Action b" }));
		expect(props.onAction).toHaveBeenCalledWith(props.actions[1]);
	});

	it("a fourth action goes under More", async () => {
		const props = renderBar({
			actions: [action("a"), action("b"), action("c"), action("d")],
		});
		expect(screen.queryByRole("button", { name: "Action d" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "More" }));
		await userEvent.click(await screen.findByText("Action d"));
		expect(props.onAction).toHaveBeenCalledWith(props.actions[3]);
	});

	it("a disabled action cannot be pressed", () => {
		renderBar({ actions: [action("a", { disabled: true })] });
		expect(
			screen.getByRole<HTMLButtonElement>("button", { name: "Action a" })
				.disabled,
		).toBe(true);
	});
});
