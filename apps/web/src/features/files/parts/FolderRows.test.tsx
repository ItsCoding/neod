import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FolderRows } from "./FolderRows";

const rows = (props: Partial<React.ComponentProps<typeof FolderRows>> = {}) => (
	<FolderRows
		folders={[]}
		state="ready"
		emptyText="Nothing."
		onOpen={() => {}}
		{...props}
	/>
);

describe("FolderRows", () => {
	it("shows a file with its badge and size, and gives nothing to press for it", () => {
		render(
			rows({
				folders: [
					{ name: "compose.yaml", file: true, badge: "compose", size: "2 KB" },
				],
			}),
		);
		expect(screen.getByRole("listitem").textContent).toBe(
			"compose.yamlcompose2 KB",
		);
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("has a tick box beside a row that asks for one; ticking does not open the row", async () => {
		const user = userEvent.setup();
		const onOpen = vi.fn();
		const onChange = vi.fn();
		render(
			rows({
				folders: [
					{
						name: "data",
						check: { label: "Back up /data", checked: false, onChange },
					},
				],
				onOpen,
			}),
		);
		await user.click(screen.getByRole("checkbox", { name: "Back up /data" }));
		expect(onChange).toHaveBeenCalledWith(true);
		expect(onOpen).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "data" }));
		expect(onOpen).toHaveBeenCalledWith("data");
	});

	it("shows an error of more than a line", () => {
		render(
			rows({
				state: "error",
				error: (
					<span role="alert">
						<b>Cannot open this folder</b> gone
					</span>
				),
			}),
		);
		expect(screen.getByRole("alert").textContent).toBe(
			"Cannot open this folder gone",
		);
	});
});
