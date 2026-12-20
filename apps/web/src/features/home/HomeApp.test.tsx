import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";

/**
 * The Overview inside the native shell (a window on a desktop, full screen on a phone): the chrome around the page, and the
 * attention items opening the app they are about. What the page shows is tested in home.test.tsx.
 */

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	history: vi.fn(),
	hostInfo: vi.fn(),
	attention: vi.fn(),
	features: vi.fn(),
}));

const STACK_ITEM = {
	id: "stack-crashloop:tracker",
	level: "error",
	title: "tracker is crash looping",
	detail: "A container of tracker restarted 4 times in the last 10 minutes.",
	href: "/docker/tracker/logs",
};

// Every call the Docker window makes to open answers with nothing: this test only follows where the item leads.
vi.mock("@/lib/trpc", () => {
	const quiet = (): unknown =>
		new Proxy(() => undefined, {
			get: (_t, key) =>
				key === "then"
					? undefined
					: key === "subscribe"
						? () => ({ unsubscribe: () => {} })
						: quiet(),
			apply: () => Promise.resolve([]),
		});
	return {
		trpcClient: new Proxy(
			{
				host: { info: { query: mocks.hostInfo } },
				features: { list: { query: mocks.features } },
				attention: {
					list: { query: mocks.attention },
					watch: { subscribe: () => ({ unsubscribe: () => {} }) },
				},
				metrics: {
					live: { subscribe: mocks.subscribe },
					history: { query: mocks.history },
				},
			},
			{ get: (target, key) => (target as never)[key] ?? quiet() },
		),
	};
});

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
] as const;

beforeEach(() => {
	mocks.subscribe.mockReset().mockImplementation(() => ({
		unsubscribe: () => {},
	}));
	mocks.history.mockReset().mockResolvedValue([]);
	mocks.hostInfo
		.mockReset()
		.mockResolvedValue({ hostname: "neo-host", os: "Debian", timeZone: "UTC" });
	mocks.attention.mockReset().mockResolvedValue([STACK_ITEM]);
	mocks.features.mockReset().mockResolvedValue([...FEATURES]);
});

describe("Overview in a desktop window", () => {
	it("says its title to the title bar and keeps the status banner as the first card", async () => {
		renderNative("/home", { device: "desktop", features: FEATURES });
		const banner = await screen.findByRole("region", { name: "System status" });
		const frame = banner.closest<HTMLElement>('[data-app-frame="home"]');
		expect(frame).not.toBeNull();
		const win = (frame as HTMLElement).closest<HTMLElement>(".wm-win");
		expect(win?.querySelector(".wm-title")?.textContent).toBe("Overview");
	});

	it("an attention item for a stack opens the Docker window at the logs of the stack", async () => {
		const user = userEvent.setup();
		renderNative("/home", { device: "desktop", features: FEATURES });
		const card = await screen.findByRole("region", { name: "Needs attention" });
		await user.click(within(card).getByRole("link", { name: /Open/ }));
		await waitFor(() =>
			expect(
				document.querySelector('.wm-win[data-app="docker"]'),
			).not.toBeNull(),
		);
		// the Overview window stays where it was
		expect(document.querySelector('[data-app-frame="home"]')).not.toBeNull();
	});
});

describe("Overview on the phone", () => {
	it("has the large title of the app above the cards", async () => {
		renderNative("/home", { device: "phone", features: FEATURES });
		await screen.findByRole("region", { name: "System status" });
		expect(
			screen.getByRole("heading", { level: 1, name: "Overview" }),
		).toBeTruthy();
	});

	it("an attention item for a stack brings the Docker app to the front", async () => {
		const user = userEvent.setup();
		renderNative("/home", { device: "phone", features: FEATURES });
		const card = await screen.findByRole("region", { name: "Needs attention" });
		await user.click(within(card).getByRole("link", { name: /Open/ }));
		await waitFor(() =>
			expect(
				document.querySelector('[data-phone-app="docker"]:not([hidden])'),
			).not.toBeNull(),
		);
		// the Overview is still mounted behind it, no longer in front
		expect(
			document.querySelector('[data-phone-app="home"]')?.hasAttribute("hidden"),
		).toBe(true);
	});
});
