import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DriveFolderList } from "./DriveFolderList";

const FEW = ["Blue Notebook", "Desktop", "Documents"];
const MANY = Array.from({ length: 14 }, (_, i) => `Folder ${i + 1}`);

function Harness({
	folders,
	start,
	onChange,
}: {
	folders: string[];
	start: string[];
	onChange?: (next: string[]) => void;
}) {
	const [chosen, setChosen] = useState(start);
	return (
		<DriveFolderList
			folders={folders}
			chosen={chosen}
			onChange={(next) => {
				setChosen(next);
				onChange?.(next);
			}}
		/>
	);
}

describe("DriveFolderList", () => {
	it("is a list with one row and one checkbox per folder, the checkbox named by its folder", () => {
		render(<Harness folders={FEW} start={FEW} />);
		const list = screen.getByRole("list", { name: "Drive folders" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		for (const [i, name] of FEW.entries()) {
			const box = within(rows[i] as HTMLElement).getByRole("checkbox", {
				name,
			});
			expect((box as HTMLInputElement).checked).toBe(true);
		}
	});

	it("gives a long name a tooltip with the whole name", () => {
		const long = "2024.03.09 Harvest Fair x Meadow Hall with a very long tail";
		render(<Harness folders={[long]} start={[]} />);
		expect(screen.getByTitle(long)).toBeTruthy();
	});

	it("ticks and unticks one folder", async () => {
		const onChange = vi.fn();
		render(<Harness folders={FEW} start={["Desktop"]} onChange={onChange} />);
		await userEvent.click(screen.getByRole("checkbox", { name: "Documents" }));
		expect(onChange).toHaveBeenLastCalledWith(["Desktop", "Documents"]);
		await userEvent.click(screen.getByRole("checkbox", { name: "Desktop" }));
		expect(onChange).toHaveBeenLastCalledWith(["Documents"]);
	});

	it("says how many are ticked and selects all or none", async () => {
		const onChange = vi.fn();
		render(<Harness folders={FEW} start={["Desktop"]} onChange={onChange} />);
		expect(screen.getByText("1 of 3 selected")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Select all" }));
		expect(onChange).toHaveBeenLastCalledWith(FEW);
		expect(screen.getByText("3 of 3 selected")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Select none" }));
		expect(onChange).toHaveBeenLastCalledWith([]);
	});

	it("has the filter box from 12 folders on, not for 11", () => {
		const names = (n: number) => Array.from({ length: n }, (_, i) => `F${i}`);
		const { unmount } = render(<Harness folders={names(11)} start={[]} />);
		expect(screen.queryByRole("searchbox")).toBeNull();
		unmount();
		render(<Harness folders={names(12)} start={[]} />);
		expect(screen.getByRole("searchbox")).toBeTruthy();
	});

	it("has no filter box for a few folders, and one for many", () => {
		const { unmount } = render(<Harness folders={FEW} start={[]} />);
		expect(screen.queryByRole("searchbox")).toBeNull();
		unmount();
		render(<Harness folders={MANY} start={[]} />);
		expect(
			screen.getByRole("searchbox", { name: "Filter folders" }),
		).toBeTruthy();
	});

	it("filters by name, ignoring case, and select all then acts on what is shown", async () => {
		const onChange = vi.fn();
		render(<Harness folders={MANY} start={["Folder 1"]} onChange={onChange} />);
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Filter folders" }),
			"folder 1",
		);
		// Folder 1, 10..14 match
		expect(screen.getAllByRole("checkbox")).toHaveLength(6);
		await userEvent.click(
			screen.getByRole("button", { name: "Select all shown" }),
		);
		expect(onChange).toHaveBeenLastCalledWith([
			"Folder 1",
			"Folder 10",
			"Folder 11",
			"Folder 12",
			"Folder 13",
			"Folder 14",
		]);
		await userEvent.click(
			screen.getByRole("button", { name: "Select none shown" }),
		);
		expect(onChange).toHaveBeenLastCalledWith([]);
	});

	it("says so when the filter matches nothing", async () => {
		render(<Harness folders={MANY} start={[]} />);
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Filter folders" }),
			"zzz",
		);
		expect(screen.getByText("No folder matches.")).toBeTruthy();
		expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
	});

	it("keeps the order of the folders when ticking one between the others", async () => {
		const onChange = vi.fn();
		render(<Harness folders={FEW} start={["Documents"]} onChange={onChange} />);
		await userEvent.click(
			screen.getByRole("checkbox", { name: "Blue Notebook" }),
		);
		expect(onChange).toHaveBeenLastCalledWith(["Blue Notebook", "Documents"]);
	});
});
