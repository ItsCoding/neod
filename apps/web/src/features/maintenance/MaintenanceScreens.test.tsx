import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appKeyOf, parentHref } from "@/features/native/nav-model";
import { renderNative } from "@/test/render-native";
import { reportHref } from "./changelogs/queries";
import { api, FEATURES, resetApi } from "./native-harness";
import {
	cveDetail,
	finding,
	findingsView,
	NEW_REPORT,
	report,
} from "./test-fixtures";

vi.mock("@/lib/trpc", async () => ({
	trpcClient: (await import("./native-harness")).api,
}));

// The shell does not mount the confirm provider (the auth gate above it does).
vi.mock("@/features/auth/ConfirmDialog", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/features/auth/ConfirmDialog")>()),
	useConfirm: () => ({
		requestConfirm: () => Promise.resolve(),
	}),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

/**
 * Findings and changelog reports as screens of the Maintenance app: the selection is in the address, so a deep link opens
 * it, a wide frame shows it beside the list and a compact one pushes it. What the pane and the tables do on their own is
 * tested in vulns.test.tsx and changelogs.test.tsx.
 */

const CVE_HREF =
	"/maintenance/vulnerabilities/CVE-2026-0001?kind=host&ref=host";

beforeEach(() => {
	resetApi();
	api.maintenance.vulns.list.query.mockResolvedValue(
		findingsView({
			lan: [
				finding(),
				finding({
					cve: "CVE-2026-0002",
					severity: "high",
					pkg: "openssh-server",
					targetKind: "vm",
					targetRef: "vm-1",
					targetName: "dev",
				}),
			],
		}),
	);
	api.maintenance.vulns.detail.query.mockImplementation(
		async (sel: { cve: string }) => cveDetail(sel.cve),
	);
	api.maintenance.changelogs.list.query.mockResolvedValue([
		NEW_REPORT,
		report(),
	]);
});

async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="maintenance"]',
		);
		if (frames.length === 0) throw new Error("no Maintenance frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

describe("the addresses of the screens", () => {
	it("belong to the Maintenance app and go up to the list of their section", () => {
		const cve = CVE_HREF;
		expect(appKeyOf(cve, "desktop")).toBe("maintenance");
		expect(appKeyOf(cve, "phone")).toBe("maintenance");
		expect(parentHref(cve)).toBe("/maintenance/vulnerabilities");
		expect(parentHref("/maintenance/changelogs/r1")).toBe(
			"/maintenance/changelogs",
		);
		expect(parentHref("/maintenance/targets/host%3Ahost")).toBe("/maintenance");
		expect(parentHref("/maintenance/vulnerabilities")).toBeNull();
	});

	it("a report is addressed by its id, and no report by the list", () => {
		expect(reportHref("r 1")).toBe("/maintenance/changelogs/r%201");
		expect(reportHref(null)).toBe("/maintenance/changelogs");
	});
});

describe("findings in a desktop window", () => {
	it("a deep link opens the finding beside the list, and Close clears the selection", async () => {
		const user = userEvent.setup();
		renderNative(CVE_HREF, { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const pane = await within(frame).findByRole("complementary", {
			name: "CVE-2026-0001",
		});
		expect(
			await within(pane).findByText("Heap overflow in libssl"),
		).toBeTruthy();
		// the list is beside it, and the row is the selected one
		expect(
			within(frame).getByTestId("mx-finding-CVE-2026-0001").className,
		).toContain("is-sel");
		await user.click(within(pane).getByRole("button", { name: "Close" }));
		await waitFor(() =>
			expect(
				within(frame).queryByRole("complementary", { name: "CVE-2026-0001" }),
			).toBeNull(),
		);
		expect(within(frame).getByTestId("mx-finding-CVE-2026-0001")).toBeTruthy();
	});

	it("selecting a finding opens the pane, selecting it again closes it, and the filters stay as they were", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance/vulnerabilities", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const filter = await within(frame).findByRole("button", {
			name: "Show ignored",
		});
		await user.click(filter);
		expect(filter.getAttribute("aria-pressed")).toBe("true");
		await user.click(
			await within(frame).findByRole("button", {
				name: "Open CVE-2026-0002 on dev",
			}),
		);
		expect(
			await within(frame).findByRole("complementary", {
				name: "CVE-2026-0002",
			}),
		).toBeTruthy();
		// the page was not started over by the new address
		expect(
			within(frame)
				.getByRole("button", { name: "Show ignored" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await user.click(
			within(frame).getByRole("button", { name: "Open CVE-2026-0002 on dev" }),
		);
		await waitFor(() =>
			expect(
				within(frame).queryByRole("complementary", { name: "CVE-2026-0002" }),
			).toBeNull(),
		);
	});
});

describe("findings in a narrow window", () => {
	it("the finding is a screen of its own, and Back goes to the list", async () => {
		const user = userEvent.setup();
		renderNative(CVE_HREF, {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByText("Heap overflow in libssl"),
		).toBeTruthy();
		// no table behind it, no pane, no sheet
		expect(within(frame).queryByTestId("mx-finding-CVE-2026-0001")).toBeNull();
		expect(within(frame).queryByRole("complementary")).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			within(frame).getByRole("link", { name: /Vulnerabilities/ }),
		);
		expect(
			await within(frame).findByTestId("mx-finding-CVE-2026-0001"),
		).toBeTruthy();
	});
});

describe("findings on the phone", () => {
	it("a finding is pushed on the list: the navigation bar has the CVE and Back to Maintenance's section", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance/vulnerabilities", {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", {
				name: "Open CVE-2026-0001 on neo-host",
			}),
		);
		expect(
			await within(frame).findByText("Heap overflow in libssl"),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			await screen.findByRole("button", { name: "Back to Maintenance" }),
		);
		expect(
			await within(frame).findByTestId("mx-finding-CVE-2026-0001"),
		).toBeTruthy();
	});

	it("a finding that cannot be read says so on its screen, with the way back", async () => {
		api.maintenance.vulns.detail.query.mockRejectedValue(new Error("gone"));
		renderNative(CVE_HREF, { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(await within(frame).findByText(/gone/)).toBeTruthy();
		expect(
			await screen.findByRole("button", { name: "Back to Maintenance" }),
		).toBeTruthy();
	});
});

describe("changelog reports", () => {
	it("a deep link opens that report beside the list (not the first one), and another row switches it", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance/changelogs/r1", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const open = await within(frame).findByTestId("mx-report");
		expect(within(open).getByText("The kernel needs a reboot.")).toBeTruthy();
		await user.click(await within(frame).findByTestId("mx-report-r2"));
		await waitFor(() =>
			expect(
				within(within(frame).getByTestId("mx-report")).getByText(
					"Nothing restarts.",
				),
			).toBeTruthy(),
		);
	});

	it("without a report in the address the newest is open, as before", async () => {
		renderNative("/maintenance/changelogs", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const open = await within(frame).findByTestId("mx-report");
		expect(within(open).getByText("Nothing restarts.")).toBeTruthy();
	});

	it("is a screen of its own in a narrow window, and Back goes to the list", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance/changelogs/r1", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByTestId("mx-report")).toBeTruthy();
		expect(within(frame).queryByTestId("mx-reports")).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(within(frame).getByRole("link", { name: /Changelogs/ }));
		expect(await within(frame).findByTestId("mx-reports")).toBeTruthy();
	});

	it("is pushed on the phone: a row opens it, the navigation bar goes back", async () => {
		const user = userEvent.setup();
		renderNative("/maintenance/changelogs", {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(await within(frame).findByTestId("mx-report-r1"));
		expect(await within(frame).findByTestId("mx-report")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(
			await screen.findByRole("button", { name: "Back to Maintenance" }),
		);
		expect(await within(frame).findByTestId("mx-reports")).toBeTruthy();
	});

	it("a run that read nothing new offers 'Show the reports', which goes to the list and not to a report called null", async () => {
		const user = userEvent.setup();
		const watchers = new Map<string, { onData: (v: unknown) => void }>();
		api.jobs.watch.subscribe.mockImplementation(
			(input: { id: string }, handlers: { onData: (v: unknown) => void }) => {
				watchers.set(input.id, handlers);
				return { unsubscribe: () => {} };
			},
		);
		const job = {
			id: "j1",
			kind: "changelog.run",
			state: "running",
			progress: null,
			message: "",
			steps: [],
			target: "waiting updates",
			createdAt: 1,
			updatedAt: 1,
			result: null,
		};
		api.maintenance.changelogs.estimate.query.mockResolvedValue({
			groups: 1,
			withoutModel: 0,
			textBytes: 1000,
			micros: 10_000,
			model: "claude-sonnet-5-5",
			searches: 1,
		});
		api.maintenance.changelogs.run.mutate.mockResolvedValue(job);
		renderNative("/maintenance/changelogs", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", { name: "Run now" }),
		);
		await user.click(await screen.findByRole("button", { name: "Run" }));
		await waitFor(() => expect(watchers.has("j1")).toBe(true));
		act(() =>
			watchers.get("j1")?.onData({
				...job,
				state: "succeeded",
				result: { reports: [] },
			}),
		);
		await user.click(
			await screen.findByRole("button", { name: "Show the reports" }),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		// the list with the newest report open, as at the address /maintenance/changelogs
		expect(await within(frame).findByTestId("mx-reports")).toBeTruthy();
		const open = await within(frame).findByTestId("mx-report");
		expect(within(open).getByText("Nothing restarts.")).toBeTruthy();
	});

	it("says so on the screen of a report that is gone", async () => {
		renderNative("/maintenance/changelogs/nope", {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(await within(frame).findByText(/no longer exists/)).toBeTruthy();
	});
});
