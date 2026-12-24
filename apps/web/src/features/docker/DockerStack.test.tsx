import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { JELLYFIN_DETAIL, SEED_STACKS, TRACKER_DETAIL } from "./test-fixtures";

/** A stack inside the native Docker app: the hero, its tabs and the old window-only address of its logs. */

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	watch: vi.fn(),
	containers: vi.fn(),
	images: vi.fn(),
	volumes: vi.fn(),
	networks: vi.fn(),
	projects: vi.fn(),
	tunnel: vi.fn(),
	hostnames: vi.fn(),
	hostInfo: vi.fn(),
	logStream: vi.fn(),
	envList: vi.fn(),
	revisions: vi.fn(),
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
			env: { list: { query: mocks.envList } },
			revisions: { query: mocks.revisions },
		},
		docker: {
			containers: { list: { query: mocks.containers } },
			images: { list: { query: mocks.images } },
			volumes: { list: { query: mocks.volumes } },
			logs: { stream: { subscribe: mocks.logStream } },
			networks: { list: { query: mocks.networks } },
		},
		imageProjects: { list: { query: mocks.projects } },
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
	mocks.tunnel
		.mockReset()
		.mockResolvedValue({ tunnel: { name: "neo", state: "healthy" } });
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mocks.hostInfo
		.mockReset()
		.mockResolvedValue({ hostname: "neo-host", os: "Debian", timeZone: "UTC" });
	mocks.logStream.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.envList.mockReset().mockResolvedValue({ vars: [], missing: [] });
	mocks.revisions.mockReset().mockResolvedValue([]);
});

async function frameOf(device: "docker" = "docker"): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			`[data-app-frame="${device}"]`,
		);
		if (frames.length === 0) throw new Error("no Docker frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

const TAB_LABELS = [
	"Overview",
	"Compose",
	"Files",
	"Environment",
	"Storage",
	"Publishing",
	"Logs",
	"Deployments",
	"Settings",
];

describe("a stack in a desktop Docker window", () => {
	it("opens with a hero card and the nine tabs, Files between Compose and Environment", async () => {
		renderNative("/docker/jellyfin", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const title = await within(frame).findByRole("heading", { level: 1 });
		expect(title.textContent).toBe("jellyfin");
		expect(title.closest(".hero")).not.toBeNull();
		const tabs = within(frame).getByRole("tablist", { name: "Stack sections" });
		expect(
			within(tabs)
				.getAllByRole("tab")
				.map((t) => t.firstChild?.textContent ?? t.textContent),
		).toEqual(TAB_LABELS);
	});

	it("shows the hero's back link to the stacks, and it stays in the one window", async () => {
		const user = userEvent.setup();
		renderNative("/docker/jellyfin", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const hero = (
			await within(frame).findByRole("heading", { level: 1 })
		).closest(".hero") as HTMLElement;
		await user.click(within(hero).getByRole("link", { name: "Stacks" }));
		await within(frame).findByRole("table");
		expect(await frameOf()).toBe(frame);
	});

	it("takes the old /logview address of a stack to its Logs tab", async () => {
		mocks.get.mockResolvedValue(TRACKER_DETAIL);
		renderNative("/docker/tracker/logview", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const tabs = await within(frame).findByRole("tablist", {
			name: "Stack sections",
		});
		await waitFor(() =>
			expect(
				within(tabs)
					.getByRole("tab", { name: /Logs/ })
					.getAttribute("aria-selected"),
			).toBe("true"),
		);
	});

	it("View logs in the More menu opens the Logs tab in the same window", async () => {
		const user = userEvent.setup();
		renderNative("/docker/jellyfin", {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", {
				name: "More actions for jellyfin",
			}),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "View logs" }),
		);
		const tabs = within(frame).getByRole("tablist", { name: "Stack sections" });
		await waitFor(() =>
			expect(
				within(tabs)
					.getByRole("tab", { name: /Logs/ })
					.getAttribute("aria-selected"),
			).toBe("true"),
		);
		expect(await frameOf()).toBe(frame);
	});
});

describe("a stack in Docker on a phone", () => {
	it("opens with the hero and no back link: the navigation bar has the back", async () => {
		renderNative("/docker/jellyfin", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		const title = await within(frame).findByRole("heading", { level: 1 });
		const hero = title.closest(".hero") as HTMLElement;
		expect(hero).not.toBeNull();
		expect(within(hero).queryByRole("link", { name: "Stacks" })).toBeNull();
	});
});
