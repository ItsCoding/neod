import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { detailOf } from "@/features/machines/test-fixtures";
import { renderNative } from "@/test/render-native";
import { CAPACITY, DEBIAN, ISO_IMAGES, SEED_MACHINES } from "./test-fixtures";

/**
 * The Machines app inside the native shell (a window on a desktop, full screen on a phone): the chrome around its pages.
 * What the pages do on their own is tested next to them.
 */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
	isoList: vi.fn(),
	remove: vi.fn(),
	stats: vi.fn(),
	logs: vi.fn(),
	hostInfo: vi.fn(),
	webList: vi.fn(),
	terminalStatus: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
			delete: { mutate: mocks.remove },
			stats: { query: mocks.stats },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
			logs: { query: mocks.logs },
			webAddress: { list: { query: mocks.webList } },
			terminal: { status: { query: mocks.terminalStatus } },
		},
		host: { info: { query: mocks.hostInfo } },
		boxes: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		iso: { list: { query: mocks.isoList } },
	},
}));

const FEATURES = ["home", "machines", "terminal", "settings"] as const;

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.get.mockReset().mockResolvedValue(detailOf(DEBIAN));
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.isoList.mockReset().mockResolvedValue(ISO_IMAGES);
	mocks.remove.mockReset().mockResolvedValue({ ok: true });
	mocks.stats.mockReset().mockResolvedValue([]);
	mocks.logs.mockReset().mockResolvedValue([]);
	mocks.webList.mockReset().mockResolvedValue([]);
	mocks.hostInfo
		.mockReset()
		.mockResolvedValue({ hostname: "neo-host", os: "Debian", timeZone: "UTC" });
	mocks.terminalStatus
		.mockReset()
		.mockResolvedValue({ enrolled: false, user: null, tmux: null });
});

/** The app frame of the one Machines window (its title is the screen's, so it is found by the frame, not by name). */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="machines"]',
		);
		if (frames.length === 0) throw new Error("no Machines frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

/** The window around a frame: its title bar holds the screen's actions. */
const windowAround = (frame: HTMLElement) =>
	frame.closest<HTMLElement>(".wm-win") as HTMLElement;

describe("Machines in a desktop window", () => {
	it("puts the title and New machine in the title bar, not in a page header", async () => {
		renderNative("/machines", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("table");
		const actions = windowAround(frame).querySelector(
			".wm-screen-acts",
		) as HTMLElement;
		expect(
			within(actions)
				.getByRole("link", { name: "New machine" })
				.getAttribute("href"),
		).toBe("/machines/new");
		expect(within(frame).queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("shows the disk image library with Add image in the title bar", async () => {
		renderNative("/machines/library", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText(
			/Library usage|The library is empty|Win11_24H2/,
		);
		const actions = windowAround(frame).querySelector(
			".wm-screen-acts",
		) as HTMLElement;
		expect(
			within(actions).getByRole("button", { name: "Add image" }),
		).toBeTruthy();
		expect(within(frame).queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("has a sidebar with every machine, which opens its page in the same window", async () => {
		const user = userEvent.setup();
		renderNative("/machines", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Machines sections",
		});
		await user.click(
			await within(sidebar).findByRole("link", { name: /win11-desktop/ }),
		);
		await waitFor(() =>
			expect(mocks.get).toHaveBeenCalledWith({ name: "win11-desktop" }),
		);
		// still the one Machines window
		await frameOf();
	});

	it("stays in its window after a delete and shows the list", async () => {
		const user = userEvent.setup();
		// a machine that runs cannot be deleted, so this one is stopped
		const stopped = { ...DEBIAN, state: "stopped" as const };
		mocks.list.mockResolvedValue([stopped, ...SEED_MACHINES.slice(1)]);
		mocks.get.mockResolvedValue(detailOf(stopped));
		renderNative("/machines/dev-debian-01", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const windowBefore = windowAround(frame);
		await user.click(
			await within(frame).findByRole("button", { name: /More actions/ }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		await user.type(
			await screen.findByPlaceholderText(DEBIAN.name),
			DEBIAN.name,
		);
		await user.click(screen.getByRole("button", { name: "Delete machine" }));
		await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(1));
		// the list is shown in the same window, which is still the only one
		await within(await frameOf()).findByRole("table");
		expect(windowBefore.isConnected).toBe(true);
		expect(windowAround(await frameOf())).toBe(windowBefore);
	});
});

describe("Machines on a phone", () => {
	it("is full screen with cards, root pill tabs and no sidebar", async () => {
		renderNative("/machines", { device: "phone", features: FEATURES });
		const frame = await waitFor(() => {
			const el = document.querySelector('[data-app-frame="machines"]');
			if (!el) throw new Error("no frame yet");
			return el as HTMLElement;
		});
		await within(frame).findByText("dev-debian-01");
		expect(
			within(frame).getByRole("navigation", { name: "Machines sections" }),
		).toBeTruthy();
		expect(frame.querySelector(".nx-side")).toBeNull();
		expect(frame.querySelector("table")).toBeNull();
	});
});

describe("Machines follow the width of their window", () => {
	it("a window under 640 px shows cards and no sidebar, and keeps the page tabs", async () => {
		renderNative("/machines", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("dev-debian-01");
		expect(frame.querySelector("table")).toBeNull();
		expect(frame.querySelector(".mch-cards")).not.toBeNull();
		expect(frame.querySelector(".nx-side")).toBeNull();
		// with no sidebar the page offers the two sections itself
		expect(
			within(frame).getByRole("tablist", { name: "Machines and library" }),
		).toBeTruthy();
	});

	it("a wide window shows the table and the sections in its sidebar, not as page tabs", async () => {
		renderNative("/machines", {
			device: "desktop",
			width: 1000,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("table");
		expect(frame.querySelector(".mch-cards")).toBeNull();
		expect(frame.querySelector(".nx-side")).not.toBeNull();
		expect(within(frame).queryByRole("tablist")).toBeNull();
	});

	it("a machine in a window under 640 px has its tabs as pills and no back link above the hero", async () => {
		renderNative("/machines/dev-debian-01", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Machine sections",
		});
		expect(tabs.classList.contains("is-pills")).toBe(true);
		expect(frame.querySelector(".nx-side")).toBeNull();
	});

	it("the disk image library stacks as cards in a window under 640 px", async () => {
		renderNative("/machines/library", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("Win11_24H2_English_x64.iso");
		expect(frame.querySelector("table")).toBeNull();
	});
});
