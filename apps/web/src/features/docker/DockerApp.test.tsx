import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { JELLYFIN_DETAIL, SEED_STACKS } from "./test-fixtures";

/**
 * The Docker app inside the native shell (a window on a desktop, full screen on a phone): the chrome around its pages.
 * What the pages do on their own is tested next to them.
 */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	watch: vi.fn(),
	containers: vi.fn(),
	images: vi.fn(),
	volumes: vi.fn(),
	networks: vi.fn(),
	projects: vi.fn(),
	project: vi.fn(),
	tunnel: vi.fn(),
	hostnames: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		// a host with no second box: the Docker pages ask which boxes there are
		boxes: {
			list: { query: async () => [] },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		stacks: {
			list: { query: mocks.list },
			get: { query: mocks.get },
			watch: { subscribe: mocks.watch },
		},
		docker: {
			containers: { list: { query: mocks.containers } },
			images: { list: { query: mocks.images } },
			volumes: { list: { query: mocks.volumes } },
			logs: { stream: { subscribe: () => ({ unsubscribe: () => {} }) } },
			networks: { list: { query: mocks.networks } },
		},
		imageProjects: {
			list: { query: mocks.projects },
			get: { query: mocks.project },
		},
		cloudflare: {
			status: { query: mocks.tunnel },
			hostnames: { query: mocks.hostnames },
		},
	},
}));

const FEATURES = [
	"home",
	"docker",
	"docker.git",
	"docker.tunnel",
	"terminal",
	"settings",
] as const;

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(SEED_STACKS);
	mocks.get.mockReset().mockResolvedValue(JELLYFIN_DETAIL);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.containers.mockReset().mockResolvedValue([]);
	mocks.images.mockReset().mockResolvedValue([]);
	mocks.volumes.mockReset().mockResolvedValue([]);
	mocks.networks.mockReset().mockResolvedValue([]);
	mocks.projects.mockReset().mockResolvedValue([]);
	mocks.project.mockReset().mockRejectedValue(new Error("unused"));
	mocks.tunnel
		.mockReset()
		.mockResolvedValue({ tunnel: { name: "neo", state: "healthy" } });
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mocks.hostInfo
		.mockReset()
		.mockResolvedValue({ hostname: "neo-host", os: "Debian", timeZone: "UTC" });
});

/** The app frame of the one Docker window (its title is the screen's, so it is found by the frame, not by name). */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="docker"]',
		);
		if (frames.length === 0) throw new Error("no Docker frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

/** The window around a frame: its title bar holds the screen's actions. */
const windowAround = (frame: HTMLElement) =>
	frame.closest<HTMLElement>(".wm-win") as HTMLElement;

describe("Docker in a desktop window", () => {
	it("puts the title, the subtitle and the actions in the title bar, not in a page header", async () => {
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("table");
		const bar = windowAround(frame);
		const actions = bar.querySelector(".wm-screen-acts") as HTMLElement;
		expect(
			within(actions)
				.getByRole("link", { name: "New stack" })
				.getAttribute("href"),
		).toBe("/docker/new");
		expect(
			within(actions).getByRole("button", { name: "Public addresses" }),
		).toBeTruthy();
		expect(
			within(actions)
				.getByRole("link", { name: "Pull image" })
				.getAttribute("href"),
		).toBe("/docker/images?pull=1");
		expect(within(frame).queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("has the five sections in the sidebar, once, and no pill row in the page", async () => {
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("table");
		const navs = within(frame).getAllByRole("navigation", {
			name: "Docker sections",
		});
		expect(navs).toHaveLength(1);
		expect(frame.querySelector(".dkr-sub")).toBeNull();
		for (const label of [
			"Stacks",
			"Containers",
			"Images",
			"Volumes",
			"Networks",
		]) {
			expect(
				within(navs[0] as HTMLElement).getByRole("link", {
					name: new RegExp(`^${label}`),
				}),
			).toBeTruthy();
		}
	});

	it("lists every stack in the sidebar, and one opens in the same window", async () => {
		const user = userEvent.setup();
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Docker sections",
		});
		await user.click(
			await within(sidebar).findByRole("link", { name: /jellyfin/ }),
		);
		await waitFor(() =>
			expect(mocks.get).toHaveBeenCalledWith({ name: "jellyfin" }),
		);
		// still the one Docker window
		const after = await frameOf();
		expect(windowAround(after)).toBe(windowAround(frame));
	});

	it("opens Public addresses from the Cloudflare Tunnel item of the sidebar", async () => {
		const user = userEvent.setup();
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const sidebar = within(frame).getByRole("navigation", {
			name: "Docker sections",
		});
		await user.click(
			await within(sidebar).findByRole("button", {
				name: /Cloudflare Tunnel/,
			}),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Public addresses")).toBeTruthy();
	});

	it("opens Public addresses from the title bar too", async () => {
		const user = userEvent.setup();
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("table");
		const actions = windowAround(frame).querySelector(
			".wm-screen-acts",
		) as HTMLElement;
		await user.click(
			within(actions).getByRole("button", { name: "Public addresses" }),
		);
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	it("adds From Dockerfile to the title bar of the Images root, and it opens the dialog", async () => {
		const user = userEvent.setup();
		renderNative("/docker/images", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const actions = windowAround(frame).querySelector(
			".wm-screen-acts",
		) as HTMLElement;
		await user.click(
			await within(actions).findByRole("link", { name: "From Dockerfile" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByLabelText("Name")).toBeTruthy();
	});
});

describe("Docker follows the width of its window", () => {
	it("a window under 640 px has no sidebar and keeps the section pills in the page", async () => {
		renderNative("/docker", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByText("jellyfin");
		expect(frame.querySelector(".nx-side")).toBeNull();
		expect(frame.querySelector(".tabs")).not.toBeNull();
		expect(
			within(frame).getByRole("tablist", { name: "Docker sections" }),
		).toBeTruthy();
	});
});

describe("the stack screens follow the width of their window", () => {
	it("a 600 px window lists the stacks as cards, a wide window as a table", async () => {
		renderNative("/docker", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const narrow = await frameOf();
		await within(narrow).findByText("jellyfin");
		expect(narrow.querySelector(".dkr-cards")).not.toBeNull();
		expect(within(narrow).queryByRole("table")).toBeNull();
	});

	it("a wide window lists the stacks as a table, not cards", async () => {
		renderNative("/docker", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		await within(frame).findByRole("table");
		expect(frame.querySelector(".dkr-cards")).toBeNull();
	});

	it("the stack's tabs are an underline strip in a wide window", async () => {
		renderNative("/docker/jellyfin", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Stack sections",
		});
		expect(tabs.classList.contains("is-pills")).toBe(false);
	});

	it("the stack's tabs are pills in a 600 px window", async () => {
		renderNative("/docker/jellyfin", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Stack sections",
		});
		expect(tabs.classList.contains("is-pills")).toBe(true);
	});

	it("the stack's tabs are pills on a phone", async () => {
		renderNative("/docker/jellyfin", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Stack sections",
		});
		expect(tabs.classList.contains("is-pills")).toBe(true);
	});

	it("the image project's tabs are pills on a phone", async () => {
		mocks.project.mockResolvedValue({
			id: "p1",
			name: "hello",
			dockerfile: "Dockerfile",
			buildArgs: {},
			createdAt: 1,
			updatedAt: 1,
			latest: null,
			baseImage: null,
			staleStacks: [],
		});
		renderNative("/docker/images/hello/files", {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Image project sections",
		});
		expect(tabs.classList.contains("is-pills")).toBe(true);
	});
});

describe("Docker on a phone", () => {
	it("is full screen with the roots as pill tabs, no sidebar and no page pills", async () => {
		renderNative("/docker", { device: "phone", features: FEATURES });
		const frame = await waitFor(() => {
			const el = document.querySelector('[data-app-frame="docker"]');
			if (!el) throw new Error("no frame yet");
			return el as HTMLElement;
		});
		await within(frame).findByText("jellyfin");
		expect(
			within(frame).getAllByRole("navigation", { name: "Docker sections" }),
		).toHaveLength(1);
		expect(frame.querySelector(".nx-side")).toBeNull();
		expect(frame.querySelector(".dkr-sub")).toBeNull();
	});
});
