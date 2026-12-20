import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { mockViewport } from "@/test/media";
import { Kebab } from "./menu";
import { ResponsiveTable, Table } from "./table";

const columns = [
	{ key: "name", label: "Name" },
	{ key: "ip", label: "IP", render: (r: { ip: string }) => <b>{r.ip}</b> },
];
const rows = [
	{ id: "a", name: "alpha", ip: "10.0.0.1" },
	{ id: "b", name: "beta", ip: "10.0.0.2" },
];

function table() {
	return (
		<ResponsiveTable
			columns={columns}
			rows={rows}
			rowKey={(r) => r.id}
			title={(r) => r.name}
			trail={(r) => r.ip}
		/>
	);
}

describe("ResponsiveTable", () => {
	it("renders a table at >= 720px", () => {
		mockViewport(true);
		render(table());
		expect(screen.getByRole("table")).toBeTruthy();
		expect(screen.getAllByRole("row")).toHaveLength(3);
		expect(document.querySelector(".lrow")).toBeNull();
	});

	it("renders list rows below 720px", () => {
		mockViewport(false);
		render(table());
		expect(screen.queryByRole("table")).toBeNull();
		expect(document.querySelectorAll(".lrow")).toHaveLength(2);
	});

	it("switches when the viewport crosses the breakpoint", () => {
		const viewport = mockViewport(true);
		render(table());
		expect(screen.getByRole("table")).toBeTruthy();
		viewport.setDesktop(false);
		expect(screen.queryByRole("table")).toBeNull();
		expect(document.querySelectorAll(".lrow")).toHaveLength(2);
		viewport.setDesktop(true);
		expect(screen.getByRole("table")).toBeTruthy();
	});
});

describe("Table row click", () => {
	it("a click inside a menu opened from the row is not a click on the row", async () => {
		mockViewport(true);
		const picked: string[] = [];
		const navigated: string[] = [];
		render(
			<Table
				columns={[
					{ key: "name", label: "Name" },
					{
						key: "_actions",
						srLabel: "Actions",
						render: (r: { id: string; name: string }) => (
							<Kebab
								items={[
									{ label: "Do it", onSelect: () => picked.push(r.name) },
								]}
							/>
						),
					},
				]}
				rows={[{ id: "a", name: "alpha" }]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={(href) => navigated.push(href)}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "More actions" }));
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "Do it" }),
		);
		expect(picked).toEqual(["alpha"]);
		expect(navigated).toEqual([]);
		// A click on the row itself still navigates.
		await userEvent.click(screen.getByText("alpha"));
		expect(navigated).toEqual(["/things/a"]);
	});
});

describe("Table row links (P-105)", () => {
	function linked(navigated: string[]) {
		return render(
			<Table
				columns={[
					{ key: "name", label: "Name" },
					{
						key: "ip",
						label: "IP",
						render: (r: { id: string; name: string; ip: string }) => (
							<button
								type="button"
								onClick={() => navigated.push(`btn ${r.id}`)}
							>
								{r.ip}
							</button>
						),
					},
				]}
				rows={[
					{ id: "a", name: "alpha", ip: "10.0.0.1" },
					{ id: "b", name: "beta", ip: "10.0.0.2" },
				]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={(href) => navigated.push(href)}
			/>,
		);
	}

	it("renders the first cell of a row with an href as a real link and keeps data-href", () => {
		linked([]);
		const link = screen.getByRole("link", { name: "alpha" });
		expect(link.getAttribute("href")).toBe("/things/a");
		expect(link.closest("tr")?.getAttribute("data-href")).toBe("/things/a");
		expect(screen.getAllByRole("link")).toHaveLength(2);
	});

	it("opens the row from the keyboard", async () => {
		const navigated: string[] = [];
		linked(navigated);
		await userEvent.tab();
		expect(document.activeElement).toBe(
			screen.getByRole("link", { name: "alpha" }),
		);
		await userEvent.keyboard("{Enter}");
		expect(navigated).toEqual(["/things/a"]);
	});

	it("leaves a modified click (new tab) to the browser", async () => {
		const navigated: string[] = [];
		linked(navigated);
		const link = screen.getByRole("link", { name: "beta" });
		fireEvent.click(link, { ctrlKey: true });
		fireEvent.click(link, { button: 1 });
		expect(navigated).toEqual([]);
	});

	it("a button in another cell is its own click target, not a click on the row", async () => {
		const navigated: string[] = [];
		linked(navigated);
		await userEvent.click(screen.getByRole("button", { name: "10.0.0.2" }));
		expect(navigated).toEqual(["btn b"]);
	});

	it("a checkbox in the first cell toggles without navigating, and the link is the next column", async () => {
		const navigated: string[] = [];
		const toggled: string[] = [];
		render(
			<Table
				columns={[
					{
						key: "select",
						srLabel: "Select",
						render: (r: { id: string; name: string }) => (
							<label>
								<input
									type="checkbox"
									aria-label={`Select ${r.name}`}
									onChange={() => toggled.push(r.id)}
								/>
							</label>
						),
					},
					{ key: "name", label: "Name" },
				]}
				rows={[{ id: "a", name: "alpha" }]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={(href) => navigated.push(href)}
			/>,
		);
		// The select cell is not wrapped in the link (no <a><label><input>).
		expect(screen.getAllByRole("link")).toHaveLength(1);
		expect(screen.getByRole("link", { name: "alpha" })).toBeTruthy();
		const box = screen.getByRole("checkbox", { name: "Select alpha" });
		await userEvent.click(box);
		await userEvent.keyboard(" ");
		expect(toggled).toEqual(["a", "a"]);
		expect(navigated).toEqual([]);
	});

	it("a click on a label or a text area in a cell does not navigate the row", async () => {
		const navigated: string[] = [];
		render(
			<Table
				columns={[
					{
						key: "select",
						srLabel: "Select",
						render: (r: { id: string; name: string }) => (
							<label data-testid="cb">
								<input type="checkbox" aria-label={`Select ${r.name}`} />
							</label>
						),
					},
					{ key: "name", label: "Name" },
					{
						key: "note",
						label: "Note",
						render: () => <textarea aria-label="Note" />,
					},
				]}
				rows={[{ id: "a", name: "alpha" }]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={(href) => navigated.push(href)}
			/>,
		);
		await userEvent.click(screen.getByTestId("cb"));
		await userEvent.click(screen.getByRole("textbox", { name: "Note" }));
		expect(navigated).toEqual([]);
	});

	it("a button inside the link cell runs without navigating", async () => {
		const navigated: string[] = [];
		render(
			<Table
				columns={[
					{
						key: "name",
						label: "Name",
						render: (r: { id: string; name: string }) => (
							<button
								type="button"
								onClick={() => navigated.push(`btn ${r.id}`)}
							>
								{r.name}
							</button>
						),
					},
				]}
				rows={[{ id: "a", name: "alpha" }]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={(href) => navigated.push(href)}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "alpha" }));
		expect(navigated).toEqual(["btn a"]);
	});

	it("a column marked link carries the row link instead of the first", () => {
		render(
			<Table
				columns={[
					{ key: "state", label: "Status" },
					{ key: "name", label: "Name", link: true },
				]}
				rows={[{ id: "a", state: "Running", name: "alpha" }]}
				rowKey={(r) => r.id}
				rowHref={(r) => `/things/${r.id}`}
				onNavigate={() => {}}
			/>,
		);
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(1);
		expect(links[0]?.textContent).toBe("alpha");
		expect(screen.getByText("Running").closest("a")).toBeNull();
	});

	it("a row without an href has no link", () => {
		render(
			<Table
				columns={columns}
				rows={rows}
				rowKey={(r) => r.id}
				onNavigate={() => {}}
			/>,
		);
		expect(screen.queryByRole("link")).toBeNull();
	});
});
