import type { MachineLogLine } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { DEBIAN, detailOf, HAOS } from "@/features/machines/test-fixtures";
import { formatTime } from "@/lib/format";
import { mockViewport } from "@/test/media";
import { LogsTab } from "./LogsTab";

const mocks = vi.hoisted(() => ({
	logs: vi.fn(),
	power: vi.fn(),
	hostInfo: vi.fn(),
	features: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			logs: { query: mocks.logs },
			power: { mutate: mocks.power },
		},
		host: { info: { query: mocks.hostInfo } },
		features: { list: { query: mocks.features } },
	},
}));

const T = Date.UTC(2026, 9, 30, 9, 0, 0);
const EVENTS: MachineLogLine[] = [
	{ at: T, level: "info", source: "neo", message: "Machine started" },
	{
		at: T + 1000,
		level: "warn",
		source: "libvirt",
		message: "Balloon is slow",
	},
	{
		at: T + 2000,
		level: "error",
		source: "libvirt",
		message: "Disk error on vda",
	},
];
const AGENT: MachineLogLine[] = [
	{ at: T, level: "info", source: "agent", message: "guest-ping: ok" },
];

function renderTab(machine = detailOf(DEBIAN)) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<LogsTab m={machine} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.logs.mockImplementation(({ source }: { source: string }) =>
		Promise.resolve(source === "events" ? EVENTS : AGENT),
	);
	mocks.power.mockResolvedValue({ ok: true });
	mocks.features.mockResolvedValue(["machines"]);
	mocks.hostInfo.mockResolvedValue({
		hostname: "neo",
		os: "Debian",
		timeZone: "UTC",
	});
	mockViewport(true);
});

describe("Logs tab", () => {
	it("shows the events first, in the host time zone", async () => {
		renderTab();
		expect(await screen.findByText(/Machine started/)).toBeTruthy();
		expect(mocks.logs).toHaveBeenCalledWith(
			expect.objectContaining({ name: "dev-debian-01", source: "events" }),
		);
		// 09:00:00 in the host's zone (UTC), written as the browser's locale writes a clock ("09:00:00" or "09:00:00 AM").
		await waitFor(() =>
			expect(screen.getByText(formatTime(T, "UTC", true))).toBeTruthy(),
		);
	});

	it("logs switch source and filter", async () => {
		renderTab();
		await screen.findByText(/Machine started/);
		await userEvent.click(screen.getByRole("button", { name: "Guest agent" }));
		expect(await screen.findByText("guest-ping: ok")).toBeTruthy();
		expect(screen.queryByText(/Machine started/)).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Events" }));
		await screen.findByText(/Machine started/);

		await userEvent.type(screen.getByLabelText("Filter lines"), "balloon");
		expect(screen.getByText(/Balloon is slow/)).toBeTruthy();
		expect(screen.queryByText(/Machine started/)).toBeNull();

		await userEvent.clear(screen.getByLabelText("Filter lines"));
		await userEvent.click(screen.getByRole("button", { name: "Errors" }));
		expect(screen.getByText(/Disk error on vda/)).toBeTruthy();
		expect(screen.queryByText(/Balloon is slow/)).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Warnings" }));
		expect(screen.getByText(/Balloon is slow/)).toBeTruthy();
		expect(screen.getByText(/Disk error on vda/)).toBeTruthy();
	});

	it("says so and offers to clear when nothing matches", async () => {
		renderTab();
		await screen.findByText(/Machine started/);
		await userEvent.type(screen.getByLabelText("Filter lines"), "zzz");
		expect(screen.getByText("No lines match")).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Clear filters" }),
		);
		expect(await screen.findByText(/Machine started/)).toBeTruthy();
	});

	it("a stopped machine has no agent to read: banner with Start", async () => {
		renderTab(detailOf(HAOS));
		await userEvent.click(screen.getByRole("button", { name: "Guest agent" }));
		const banner = await screen.findByRole("status");
		expect(
			within(banner).getByText("Guest agent is not reachable"),
		).toBeTruthy();
		expect(mocks.logs).not.toHaveBeenCalledWith(
			expect.objectContaining({ source: "agent" }),
		);
		await userEvent.click(
			within(banner).getByRole("button", { name: "Start machine" }),
		);
		expect(mocks.power).toHaveBeenCalledWith(
			expect.objectContaining({ name: "haos", action: "start" }),
		);
	});

	it("shows the error when the log cannot be read", async () => {
		mocks.logs.mockRejectedValue(new Error("virsh is not answering"));
		renderTab();
		expect(await screen.findByText("virsh is not answering")).toBeTruthy();
	});

	it("the QEMU source is hidden without the feature", async () => {
		renderTab();
		await screen.findByText(/Machine started/);
		expect(screen.getByRole("button", { name: "Guest agent" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "QEMU" })).toBeNull();
	});

	it("with the feature the QEMU log is offered, read from the machine, and also for a stopped machine", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.qemu-log"]);
		mocks.logs.mockImplementation(({ source }: { source: string }) =>
			Promise.resolve(
				source === "qemu"
					? [
							{
								at: T,
								level: "info",
								source: "qemu",
								message: "char device redirected to /dev/pts/3",
							},
						]
					: EVENTS,
			),
		);
		renderTab(detailOf(HAOS));
		await userEvent.click(await screen.findByRole("button", { name: "QEMU" }));
		expect(await screen.findByText(/char device redirected/)).toBeTruthy();
		expect(mocks.logs).toHaveBeenCalledWith(
			expect.objectContaining({ name: "haos", source: "qemu", lines: 500 }),
		);
	});

	it("log text is rendered as text, never as markup", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.qemu-log"]);
		const evil = "<img src=x onerror=alert(1)> <script>boom()</script>";
		mocks.logs.mockImplementation(({ source }: { source: string }) =>
			Promise.resolve(
				source === "qemu"
					? [{ at: T, level: "info", source: "qemu", message: evil }]
					: EVENTS,
			),
		);
		const { container } = renderTab();
		await userEvent.click(await screen.findByRole("button", { name: "QEMU" }));
		expect(await screen.findByText(evil)).toBeTruthy();
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("script")).toBeNull();
	});

	it("says what to check when the helper is not running", async () => {
		mocks.features.mockResolvedValue(["machines", "machines.qemu-log"]);
		mocks.logs.mockImplementation(({ source }: { source: string }) =>
			source === "qemu"
				? Promise.reject(
						new Error(
							"The QEMU log needs neo-helper (sudo systemctl status neo-helper.socket)",
						),
					)
				: Promise.resolve(EVENTS),
		);
		renderTab();
		await userEvent.click(await screen.findByRole("button", { name: "QEMU" }));
		expect(await screen.findByText(/needs neo-helper/)).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderTab();
		await screen.findByText(/Machine started/);
		const results = await axe(container);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});
