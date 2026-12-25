import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { mockViewport } from "@/test/media";
import { Button } from "./button";
import { Empty, EmptyLine, Skeleton } from "./empty";
import { Field, Input, Slider } from "./fields";
import { FormFooter } from "./form-footer";
import { PageHeader } from "./page-header";
import { Refreshing } from "./refreshing";
import { RetryButton } from "./retry-button";

beforeEach(() => {
	mockViewport(true);
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
});

describe("Button disabledReason (rule 7)", () => {
	it("blocks the click, stays focusable and carries the reason as its description", async () => {
		const onClick = vi.fn();
		render(
			<Button onClick={onClick} disabledReason="Add a share first">
				Back up now
			</Button>,
		);
		const button = screen.getByRole("button", { name: "Back up now" });
		expect(button.getAttribute("aria-disabled")).toBe("true");
		expect((button as HTMLButtonElement).disabled).toBe(false);
		const description = document.getElementById(
			button.getAttribute("aria-describedby") ?? "",
		);
		expect(description?.textContent).toBe("Add a share first");
		await userEvent.click(button);
		expect(onClick).not.toHaveBeenCalled();
		button.focus();
		expect(document.activeElement).toBe(button);
	});

	it("shows the reason as a tooltip on focus", async () => {
		render(<Button disabledReason="Add a share first">Back up now</Button>);
		await userEvent.tab();
		expect(await screen.findByRole("tooltip")).toBeTruthy();
		expect(screen.getByRole("tooltip").textContent).toContain(
			"Add a share first",
		);
	});

	it("the reason wins over `disabled`: the button stays focusable and the tooltip reachable", async () => {
		const onClick = vi.fn();
		render(
			<Button disabled onClick={onClick} disabledReason="Add a share first">
				Back up now
			</Button>,
		);
		const button = screen.getByRole("button", {
			name: "Back up now",
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(false);
		expect(button.getAttribute("aria-disabled")).toBe("true");
		await userEvent.tab();
		expect(document.activeElement).toBe(button);
		expect((await screen.findByRole("tooltip")).textContent).toContain(
			"Add a share first",
		);
		await userEvent.click(button);
		expect(onClick).not.toHaveBeenCalled();
	});

	it("a loading button ignores the mouse, Enter and Space", async () => {
		const onClick = vi.fn();
		render(
			<Button loading onClick={onClick}>
				Save
			</Button>,
		);
		const button = screen.getByRole("button", { name: "Save" });
		await userEvent.click(button);
		button.focus();
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard(" ");
		expect(onClick).not.toHaveBeenCalled();
	});

	it("a loading submit button does not submit its form from the keyboard", async () => {
		const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
		render(
			<form onSubmit={onSubmit}>
				<input aria-label="Name" />
				<Button type="submit" loading>
					Save
				</Button>
			</form>,
		);
		await userEvent.type(screen.getByLabelText("Name"), "x{Enter}");
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("FormFooter keeps its phone app mounted only while something is unsaved", () => {
		const { Kept, held } = keptApp();
		const footer = (dirtyCount: number) => (
			<FormFooter
				dirtyCount={dirtyCount}
				onSave={() => {}}
				onDiscard={() => {}}
			/>
		);
		const { rerender } = render(footer(1), { wrapper: Kept });
		expect(held()).toBe(true);
		rerender(footer(0));
		expect(held()).toBe(false);
	});

	it("FormFooter Save does not run twice while it is saving", async () => {
		const onSave = vi.fn();
		render(
			<FormFooter dirtyCount={1} onSave={onSave} onDiscard={() => {}} saving />,
		);
		screen.getByRole("button", { name: "Save" }).focus();
		await userEvent.keyboard("{Enter}");
		expect(onSave).not.toHaveBeenCalled();
	});

	it("is a normal button without a reason", async () => {
		const onClick = vi.fn();
		render(<Button onClick={onClick}>Back up now</Button>);
		const button = screen.getByRole("button", { name: "Back up now" });
		expect(button.getAttribute("aria-disabled")).toBeNull();
		expect(button.getAttribute("aria-describedby")).toBeNull();
		await userEvent.click(button);
		expect(onClick).toHaveBeenCalledTimes(1);
	});
});

describe("states (rule 7)", () => {
	it("every Skeleton tells screen readers it is loading", () => {
		const { unmount } = render(<Skeleton />);
		expect(screen.getByRole("status").textContent).toBe("Loading…");
		unmount();
		render(<Skeleton kind="rows" lines={2} />);
		expect(screen.getByRole("status").textContent).toBe("Loading…");
		expect(document.querySelectorAll(".lrow")).toHaveLength(2);
	});

	it("EmptyLine is one line with an optional next step", () => {
		render(
			<EmptyLine action={<button type="button">Add a share</button>}>
				No shares yet.
			</EmptyLine>,
		);
		expect(screen.getByText("No shares yet.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add a share" })).toBeTruthy();
	});

	it("Empty still renders its title and actions", () => {
		render(
			<Empty
				title="No machines"
				actions={<button type="button">New machine</button>}
			/>,
		);
		expect(screen.getByRole("heading", { name: "No machines" })).toBeTruthy();
	});

	it("Refreshing dims its content and shows a top bar only while active", () => {
		const { container, rerender } = render(
			<Refreshing active={false}>
				<p>chart</p>
			</Refreshing>,
		);
		expect(container.querySelector(".refreshing-bar")).toBeNull();
		expect(
			container.querySelector(".refreshing")?.hasAttribute("data-active"),
		).toBe(false);
		rerender(
			<Refreshing active>
				<p>chart</p>
			</Refreshing>,
		);
		expect(container.querySelector(".refreshing-bar")).toBeTruthy();
		expect(
			container.querySelector(".refreshing")?.hasAttribute("data-active"),
		).toBe(true);
		expect(screen.getByText("chart")).toBeTruthy();
	});

	it("RetryButton says 'Try again' and calls back", async () => {
		const onClick = vi.fn();
		render(<RetryButton onClick={onClick} />);
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(onClick).toHaveBeenCalledTimes(1);
	});
});

describe("FormFooter (rule 9)", () => {
	it("counts the unsaved changes, discards and saves", async () => {
		const onSave = vi.fn();
		const onDiscard = vi.fn();
		const { container } = render(
			<FormFooter dirtyCount={2} onSave={onSave} onDiscard={onDiscard} />,
		);
		expect(screen.getByText("2 unsaved changes")).toBeTruthy();
		expect(
			container.querySelector(".form-footer")?.classList.contains("is-dirty"),
		).toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(onDiscard).toHaveBeenCalledTimes(1);
		expect(onSave).toHaveBeenCalledTimes(1);
	});

	it("says '1 unsaved change' and is quiet when nothing changed", () => {
		const { container, rerender } = render(
			<FormFooter dirtyCount={1} onSave={() => {}} onDiscard={() => {}} />,
		);
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
		rerender(
			<FormFooter dirtyCount={0} onSave={() => {}} onDiscard={() => {}} />,
		);
		expect(
			container.querySelector(".form-footer")?.classList.contains("is-dirty"),
		).toBe(false);
		expect(screen.queryByText(/unsaved/)).toBeNull();
		expect(
			(screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("gives a reason when Save is blocked although something changed", () => {
		render(
			<FormFooter
				dirtyCount={1}
				onSave={() => {}}
				onDiscard={() => {}}
				disabledReason="The port must be a number"
			/>,
		);
		expect(
			screen
				.getByRole("button", { name: "Save" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});
});

describe("PageHeader", () => {
	it("renders a back link, a status line and badges", () => {
		render(
			<PageHeader
				title="web01"
				back={{ label: "Machines", href: "/machines" }}
				status={<span>Running</span>}
				badges={<span>Beta</span>}
			/>,
		);
		expect(
			screen.getByRole("link", { name: "Machines" }).getAttribute("href"),
		).toBe("/machines");
		expect(screen.getByText("Running")).toBeTruthy();
		expect(
			screen.getByRole("heading", { name: /web01/ }).textContent,
		).toContain("Beta");
	});

	it("is unchanged without the new props", () => {
		const { container } = render(
			<PageHeader title="Machines" subtitle="Two" />,
		);
		expect(container.querySelector(".ph-back")).toBeNull();
		expect(container.querySelector(".ph-status")).toBeNull();
	});
});

describe("Slider format", () => {
	it("shows and speaks the value through format, and keeps the number and unit without it", () => {
		const { rerender } = render(
			<Slider
				label="Disk size"
				min={1}
				max={10}
				value={5}
				format={(v) => `${v * 1.5} GB`}
			/>,
		);
		const slider = screen.getByRole("slider", { name: "Disk size" });
		expect(slider.getAttribute("aria-valuetext")).toBe("7.5 GB");
		expect(screen.getByText("7.5 GB")).toBeTruthy();
		rerender(<Slider label="Disk size" min={1} max={10} value={5} unit="GB" />);
		expect(slider.getAttribute("aria-valuetext")).toBeNull();
		expect(screen.getByText("5")).toBeTruthy();
		expect(screen.getByText("GB")).toBeTruthy();
	});
});

describe("Field: its error reaches a screen reader", () => {
	const form = (error?: string) => (
		<Field label="Name" htmlFor="name" error={error}>
			<div>
				<Input id="name" aria-describedby="hint" />
			</div>
		</Field>
	);

	it("is announced and describes its control, and is gone with the error", () => {
		const view = render(form("Enter a name."));
		const control = screen.getByRole("textbox", { name: "Name" });
		const error = screen.getByRole("alert");
		expect(error.textContent).toContain("Enter a name.");
		expect(control.getAttribute("aria-describedby")?.split(" ")).toEqual([
			"hint",
			error.id,
		]);
		view.rerender(form("That name is taken."));
		expect(control.getAttribute("aria-describedby")?.split(" ")).toEqual([
			"hint",
			screen.getByRole("alert").id,
		]);
		view.rerender(form());
		expect(screen.queryByRole("alert")).toBeNull();
		expect(control.getAttribute("aria-describedby")).toBe("hint");
	});
});
