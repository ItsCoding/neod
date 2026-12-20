import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TimeSeriesChart } from "./TimeSeriesChart";

const data = [1, 2, null, null, 5, 6];

function chart() {
	return (
		<TimeSeriesChart
			series={[{ data, label: "CPU", unit: " %", dec: 0 }]}
			times={["a", "b", "c", "d", "e", "f"]}
			max={10}
			ticks={[5, 10]}
			ariaLabel="CPU usage"
		/>
	);
}

describe("TimeSeriesChart", () => {
	it("draws a gap for null points: one line segment per run of values", () => {
		render(chart());
		expect(document.querySelectorAll("path.ch-ln")).toHaveLength(2);
	});

	it("draws a single line when there are no gaps", () => {
		render(
			<TimeSeriesChart
				series={[{ data: [1, 2, 3, 4] }]}
				max={10}
				ariaLabel="solid"
			/>,
		);
		expect(document.querySelectorAll("path.ch-ln")).toHaveLength(1);
	});

	it("is keyboard focusable and steps through points, reporting gaps", async () => {
		const user = userEvent.setup();
		render(chart());
		await user.tab();
		const el = screen.getByLabelText("CPU usage");
		expect(el.tabIndex).toBe(0);
		expect(document.activeElement).toBe(el);
		expect(screen.getByRole("status").textContent).toContain("6 %");
		await user.keyboard("{ArrowLeft}{ArrowLeft}");
		expect(screen.getByRole("status").textContent).toContain("no data");
		await user.keyboard("{Home}");
		expect(screen.getByRole("status").textContent).toContain("1 %");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("status")).toBeNull();
	});
});

describe("TimeSeriesChart axis labels (P-113)", () => {
	it("renders three identical 'now' labels as one, without a duplicate-key warning", () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		render(
			<TimeSeriesChart
				series={[{ data: [1, 2, 3] }]}
				max={10}
				xlabels={["now", "now", "now"]}
				ariaLabel="CPU usage"
			/>,
		);
		expect(screen.getAllByText("now")).toHaveLength(1);
		const duplicateKey = errors.mock.calls.some((call) =>
			String(call[0]).includes("same key"),
		);
		expect(duplicateKey).toBe(false);
		errors.mockRestore();
	});

	it("keeps distinct labels in their places and drops a repeat of the label before", () => {
		render(
			<TimeSeriesChart
				series={[{ data: [1, 2, 3] }]}
				max={10}
				xlabels={["04:00", "04:00", "05:00"]}
				ariaLabel="CPU usage"
			/>,
		);
		expect(screen.getAllByText("04:00")).toHaveLength(1);
		expect(screen.getAllByText("05:00")).toHaveLength(1);
	});
});
