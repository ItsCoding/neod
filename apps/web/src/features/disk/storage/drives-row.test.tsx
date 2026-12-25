import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDrivesRow } from "./rows";

// Home's "Drives" row: how many drives on how many computers, or how many are failing or worn.

const api = vi.hoisted(() => ({
	disk: { health: { list: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const access = vi.hoisted(() => ({ levels: undefined as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ levels: access.levels }),
}));

const drive = (
	box: string,
	health = "healthy",
	shortLife = false,
): unknown => ({ box, health, shortLife });
const answer = (...drives: unknown[]) =>
	api.disk.health.list.query.mockResolvedValue({ boxes: [], drives, at: 1 });

function Probe() {
	const row = useDrivesRow();
	return row ? (
		<p data-tone={row.tone ?? ""}>
			{row.title}|{row.sub}|{row.value}|{row.href}
		</p>
	) : (
		<p>none</p>
	);
}
const show = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<Probe />
		</QueryClientProvider>,
	);
const text = async (expected: string) =>
	waitFor(() =>
		expect(screen.getByRole("paragraph").textContent).toBe(expected),
	);

beforeEach(() => {
	vi.resetAllMocks();
	access.levels = undefined;
});

describe("the Drives row", () => {
	it("counts the drives and the computers", async () => {
		answer(
			drive("local"),
			drive("local", "nodata"),
			drive("local", "asleep"),
			drive("box-1"),
		);
		show();
		await text("Drives|4 drives on 2 boxes|Healthy|/disk/drives");
		expect(screen.getByRole("paragraph").dataset.tone).toBe("");
	});

	it("says one drive of one computer", async () => {
		answer(drive("local"));
		show();
		await text("Drives|1 drive|Healthy|/disk/drives");
	});

	it("a failing drive comes before every warning", async () => {
		answer(drive("local", "failing"), drive("local", "warning"));
		show();
		await text("Drives|1 drive failing|Failing|/disk/drives");
		expect(screen.getByRole("paragraph").dataset.tone).toBe("warn");
	});

	it("says when drives last less than a year, or have another warning", async () => {
		answer(drive("local", "warning", true), drive("local"));
		const first = show();
		await text("Drives|1 drive lasts less than a year|Warning|/disk/drives");
		first.unmount();
		answer(drive("local", "warning", true), drive("local", "warning"));
		show();
		await text("Drives|2 drives with a warning|Warning|/disk/drives");
	});

	it("no health data at all", async () => {
		answer(drive("local", "nodata"));
		show();
		await text("Drives|1 drive|No health data|/disk/drives");
	});

	it("is not there without drives, and asks nothing on a network that may not see the Disk app", async () => {
		answer();
		const first = show();
		await waitFor(() =>
			expect(api.disk.health.list.query).toHaveBeenCalledOnce(),
		);
		expect(screen.getByRole("paragraph").textContent).toBe("none");
		first.unmount();
		api.disk.health.list.query.mockClear();
		access.levels = { activity: "hidden" };
		show();
		expect(screen.getByRole("paragraph").textContent).toBe("none");
		expect(api.disk.health.list.query).not.toHaveBeenCalled();
	});
});
