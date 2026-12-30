import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataDisksRow } from "./rows";

// Home's "Data disks" row: what is free on them, or the one with a problem.

const api = vi.hoisted(() => ({
	disk: { data: { list: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const access = vi.hoisted(() => ({ levels: undefined as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ levels: access.levels }),
}));

const GB = 1000 ** 3;
const disk = (
	name: string,
	state = "ready",
	freeBytes: number | null = GB,
) => ({
	name,
	state,
	freeBytes,
});
const answer = (...disks: unknown[]) =>
	api.disk.data.list.query.mockResolvedValue({
		disks,
		leftovers: [],
		unreadable: [],
	});

function Probe() {
	const row = useDataDisksRow();
	return row ? (
		<p data-tone={row.tone ?? ""}>
			{row.title}|{row.sub}|{row.value}|{row.href}
		</p>
	) : (
		<p>none</p>
	);
}
const show = async (expected: string, tone = "") => {
	const view = render(
		<QueryClientProvider client={new QueryClient()}>
			<Probe />
		</QueryClientProvider>,
	);
	await waitFor(() =>
		expect(screen.getByRole("paragraph").textContent).toBe(expected),
	);
	expect(screen.getByRole("paragraph").dataset.tone ?? "").toBe(tone);
	view.unmount();
};

beforeEach(() => {
	vi.resetAllMocks();
	access.levels = undefined;
});

describe("the Data disks row", () => {
	it("says what is free", async () => {
		answer(disk("Archive"));
		await show("Data disks|Archive|1 GB free|/disk/drives");
		answer(disk("Archive"), disk("Media", "stopped", null));
		await show("Data disks|1 of 2 connected|1 GB free|/disk/drives");
	});

	it("names the disk with a problem, a missing one first", async () => {
		answer(disk("Archive", "missing", null));
		await show("Data disks|Archive|Missing|/disk/drives", "warn");
		answer(
			disk("Media", "read-only"),
			disk("Archive", "missing", null),
			disk("Photos"),
		);
		await show("Data disks|Archive and 1 more|Missing|/disk/drives", "warn");
	});

	it("a disk with errors is said as that", async () => {
		answer(disk("Archive", "errors", null));
		await show("Data disks|Archive|Has errors|/disk/drives", "warn");
	});

	it("a disk the owner stopped is no problem", async () => {
		answer(disk("Archive", "stopped", null));
		await show("Data disks|Archive|Stopped|/disk/drives");
	});

	it("is not there without a data disk, and does not ask where Settings are hidden", async () => {
		answer();
		await show("none");
		api.disk.data.list.query.mockClear();
		access.levels = { settings: "hidden" };
		await show("none");
		expect(api.disk.data.list.query).not.toHaveBeenCalled();
	});
});
