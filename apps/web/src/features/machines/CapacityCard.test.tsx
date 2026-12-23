import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CapacityCard } from "./CapacityCard";
import { CAPACITY } from "./test-fixtures";

// The card links to the wizard; the router is not what is tested here.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
	}: {
		href: string;
		children: React.ReactNode;
	}) => <a href={href}>{children}</a>,
}));

const GIB = 1e9;

const widths = (bar: HTMLElement) =>
	[...bar.querySelectorAll("i")].map((i) =>
		Number.parseFloat((i as HTMLElement).style.width),
	);

describe("CapacityCard disk bar", () => {
	it("stacked bar segments sum: machines, other on the disk, free", () => {
		render(<CapacityCard capacity={CAPACITY} machinesBytes={260 * GIB} />);
		const bar = screen.getByRole("img", { name: /Machines/ });
		const parts = widths(bar);
		expect(parts).toHaveLength(3);
		expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 1);
		// 260 of 931 GiB are the machines, 519 are free, the rest (152) is other data
		expect(parts[0]).toBeCloseTo((260 / 931) * 100, 1);
		expect(parts[1]).toBeCloseTo((152 / 931) * 100, 1);
		expect(parts[2]).toBeCloseTo((519 / 931) * 100, 1);
		expect(bar.getAttribute("aria-label")).toContain("Other on disk");
	});

	it("machines can never be more than the pool has written, and other never goes negative", () => {
		render(<CapacityCard capacity={CAPACITY} machinesBytes={900 * GIB} />);
		const parts = widths(screen.getByRole("img", { name: /Machines/ }));
		expect(parts.every((p) => p >= 0)).toBe(true);
		expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 1);
		expect(parts[0]).toBeCloseTo((412 / 931) * 100, 1);
	});

	it("a pool of size 0 draws no NaN widths", () => {
		render(
			<CapacityCard
				capacity={{
					...CAPACITY,
					pool: { capacityBytes: 0, allocationBytes: 0, availableBytes: 0 },
				}}
				machinesBytes={0}
			/>,
		);
		expect(screen.queryByRole("img", { name: /Machines/ })).toBeNull();
	});

	it("the note says what the machines use and what is provisioned (thin)", () => {
		render(<CapacityCard capacity={CAPACITY} machinesBytes={260 * GIB} />);
		expect(
			screen.getByText(/260 GB used by machines · 260 GB provisioned \(thin\)/),
		).toBeTruthy();
	});
});

describe("CapacityCard threads: says what is true for free, exactly full and oversubscribed", () => {
	const at = (assigned: number) => ({ ...CAPACITY, assignedVcpus: assigned });

	it("free threads (0 of 12) are not 'fully assigned', in the sentence and under the bar", () => {
		render(<CapacityCard capacity={at(0)} machinesBytes={0} />);
		expect(screen.queryByText(/ully assigned/)).toBeNull();
		expect(screen.queryByText(/ersubscribed/)).toBeNull();
		expect(screen.getByText("12 threads free")).toBeTruthy();
		expect(
			screen.getByText(/12 of 12 CPU threads are not assigned/),
		).toBeTruthy();
	});

	it("some free: says how many are free", () => {
		render(<CapacityCard capacity={at(9)} machinesBytes={0} />);
		expect(screen.getByText("3 threads free")).toBeTruthy();
		expect(
			screen.getByText(/3 of 12 CPU threads are not assigned/),
		).toBeTruthy();
	});

	it("one thread free reads 'is', not 'are'", () => {
		render(<CapacityCard capacity={at(11)} machinesBytes={0} />);
		expect(screen.getByText("1 thread free")).toBeTruthy();
		expect(
			screen.getByText(/1 of 12 CPU threads is not assigned/),
		).toBeTruthy();
	});

	it("exactly full is fully assigned", () => {
		render(<CapacityCard capacity={at(12)} machinesBytes={0} />);
		expect(screen.getByText("Fully assigned, shared when busy")).toBeTruthy();
		expect(screen.getByText(/CPU threads are fully assigned/)).toBeTruthy();
	});

	it("more than there are is oversubscribed", () => {
		render(<CapacityCard capacity={at(18)} machinesBytes={0} />);
		expect(screen.getByText("Oversubscribed ×1.5")).toBeTruthy();
		expect(screen.getByText(/CPU threads are oversubscribed/)).toBeTruthy();
	});
});
