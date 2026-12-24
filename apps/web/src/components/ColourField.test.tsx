import { type Color, shownColor } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { ColourField } from "./ColourField";

const api = vi.hoisted(() => ({
	look: {
		custom: {
			list: { query: vi.fn() },
			add: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const onChange = vi.fn();
const onSubmit = vi.fn();

function Harness({
	start,
	like,
}: {
	start: Color | null;
	like?: { color?: Color };
}) {
	const [value, setValue] = useState<Color | null>(start);
	return (
		// the saved-server field sits in a form
		<form
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit();
			}}
		>
			<ColourField
				value={value}
				like={like}
				sample="web-01"
				onChange={(next) => {
					onChange(next);
					setValue(next);
				}}
			/>
			<button type="submit">Save</button>
		</form>
	);
}

function renderField(start: Color | null, like?: { color?: Color }) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<Harness start={start} like={like} />
		</QueryClientProvider>,
	);
}

const radio = (name: string) =>
	screen.getByRole("radio", { name }) as HTMLInputElement;
const own = () => screen.getByRole("group", { name: "Your colours" });
const custom = () => screen.getByRole("group", { name: "Custom colour" });
const code = () =>
	screen.getByRole("textbox", { name: /Colour code/ }) as HTMLInputElement;

beforeEach(() => {
	onChange.mockReset();
	onSubmit.mockReset();
	api.look.custom.list.query.mockReset().mockResolvedValue([]);
	api.look.custom.add.mutate
		.mockReset()
		.mockImplementation(async ({ color }) => [color]);
	api.look.custom.remove.mutate.mockReset().mockResolvedValue([]);
});

describe("the colour field", () => {
	it("offers the 20 named colours by name, each drawn as it is shown", async () => {
		renderField("blue");
		const named = within(
			screen.getByRole("group", { name: "Named colours" }),
		).getAllByRole("radio");
		expect(named).toHaveLength(20);
		expect(radio("Blue").checked).toBe(true);
		const mark = radio("Green").closest("label") as HTMLElement;
		expect(mark.style.getPropertyValue("--c-dark")).toBe("#4ade80");
		expect(mark.style.getPropertyValue("--c-light")).toBe("#15a24a");
		expect(screen.getByText("Selected: Blue.")).toBeTruthy();
		await screen.findByText("Your colours: none yet");
	});

	it("is walked with the arrow keys, also across your own colours", async () => {
		const user = userEvent.setup();
		api.look.custom.list.query.mockResolvedValue(["#d9774f"]);
		renderField("sand");
		await screen.findByRole("radio", { name: "Custom #d9774f" });
		radio("Sand").focus();
		await user.keyboard("{ArrowRight}");
		expect(onChange).toHaveBeenLastCalledWith("gray");
		await user.keyboard("{ArrowRight}");
		expect(onChange).toHaveBeenLastCalledWith("#d9774f");
		expect(radio("Custom #d9774f").checked).toBe(true);
	});

	it("adds an own colour, selects it and shows it under your colours", async () => {
		const user = userEvent.setup();
		renderField("blue");
		await user.click(screen.getByRole("button", { name: "Custom…" }));
		expect(code().value).toBe("#c2571f");
		await user.clear(code());
		await user.type(code(), "#FFEE00");
		// the preview says what each theme draws
		expect(within(custom()).getByText("As picked")).toBeTruthy();
		expect(within(custom()).getByText("Made darker")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Use this colour" }));
		expect(api.look.custom.add.mutate).toHaveBeenCalledWith({
			color: "#ffee00",
		});
		await waitFor(() =>
			expect(document.activeElement).toBe(radio("Custom #ffee00")),
		);
		expect(onChange).toHaveBeenLastCalledWith("#ffee00");
		expect(radio("Custom #ffee00").checked).toBe(true);
		expect(screen.queryByRole("group", { name: "Custom colour" })).toBeNull();
		expect(within(own()).getByRole("radio")).toBe(radio("Custom #ffee00"));
		expect(screen.getByText(/darker in light mode/)).toBeTruthy();
		expect(shownColor("#ffee00", "light")).not.toBe("#ffee00");
	});

	it("takes a code with Enter without sending the form, and nothing that is not a code", async () => {
		const user = userEvent.setup();
		renderField("blue");
		await user.click(screen.getByRole("button", { name: "Custom…" }));
		await user.clear(code());
		await user.type(code(), "#12345{Enter}");
		expect(code().getAttribute("aria-invalid")).toBe("true");
		expect(
			screen
				.getByRole("button", { name: "Use this colour" })
				.hasAttribute("disabled"),
		).toBe(true);
		expect(api.look.custom.add.mutate).not.toHaveBeenCalled();
		await user.type(code(), "6{Enter}");
		expect(api.look.custom.add.mutate).toHaveBeenCalledWith({
			color: "#123456",
		});
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("says why a colour could not be saved and keeps the panel open", async () => {
		const user = userEvent.setup();
		const full = "24 colours of your own are saved. Remove one first.";
		api.look.custom.add.mutate.mockRejectedValue(trpcError(full, "CONFLICT"));
		renderField("blue");
		await user.click(screen.getByRole("button", { name: "Custom…" }));
		await user.click(screen.getByRole("button", { name: "Use this colour" }));
		expect((await screen.findByRole("alert")).textContent).toContain(full);
		expect(custom()).toBeTruthy();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("removes one of your colours and keeps it selected where it is used", async () => {
		const user = userEvent.setup();
		api.look.custom.list.query.mockResolvedValue(["#d9774f", "#8fbf9f"]);
		api.look.custom.remove.mutate.mockResolvedValue(["#8fbf9f"]);
		renderField("#d9774f");
		const removal = (color: string) =>
			screen.queryByRole("button", {
				name: `Remove ${color} from your colours`,
			});
		const start = await screen.findByRole("button", {
			name: "Remove colours",
		});
		// nothing on a swatch takes a colour off the list until the owner asked for that
		expect(removal("#d9774f")).toBeNull();
		await user.click(radio("Custom #8fbf9f"));
		expect(api.look.custom.remove.mutate).not.toHaveBeenCalled();
		onChange.mockReset();
		await user.click(radio("Custom #d9774f"));
		onChange.mockReset();

		await user.click(start);
		await user.click(removal("#d9774f") as HTMLElement);
		expect(api.look.custom.remove.mutate).toHaveBeenCalledWith({
			color: "#d9774f",
		});
		await waitFor(() => expect(removal("#d9774f")).toBeNull());
		// in use still: shown as the selected swatch, with nothing to remove
		expect(radio("Custom #d9774f").checked).toBe(true);
		expect(onChange).not.toHaveBeenCalled();
		expect(document.activeElement?.textContent).toBe("Done");

		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(removal("#8fbf9f")).toBeNull();
		expect(radio("Custom #8fbf9f")).toBeTruthy();
	});

	it("leaves the removing once the last colour is gone", async () => {
		const user = userEvent.setup();
		api.look.custom.list.query.mockResolvedValue(["#d9774f"]);
		renderField("blue");
		await user.click(
			await screen.findByRole("button", { name: "Remove colours" }),
		);
		await user.click(
			screen.getByRole("button", { name: "Remove #d9774f from your colours" }),
		);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Done" })).toBeNull(),
		);
		expect(screen.queryByRole("button", { name: "Remove colours" })).toBeNull();
		expect(document.activeElement?.textContent).toBe("Custom…");
	});

	it("offers 'Like its box' for a machine, named after the box's colour", async () => {
		const user = userEvent.setup();
		renderField("violet", { color: "teal" });
		await user.click(radio("Like its box (teal)"));
		expect(onChange).toHaveBeenLastCalledWith(null);
		expect(screen.getByText("Selected: like its box.")).toBeTruthy();
		expect(radio("Violet").checked).toBe(false);
	});

	it("has no accessibility violations", async () => {
		api.look.custom.list.query.mockResolvedValue(["#d9774f"]);
		const { container } = renderField(null, { color: "teal" });
		await screen.findByRole("radio", { name: "Custom #d9774f" });
		await userEvent.click(screen.getByRole("button", { name: "Custom…" }));
		expect((await axe(container)).violations).toEqual([]);
	});
});
