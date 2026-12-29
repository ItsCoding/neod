import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import type { FeatureId } from "@/lib/trpc";
import { SettingsTabs } from "./SettingsTabs";

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"updates",
	"activity",
	"desktop",
];

const host: AppHost = {
	kind: "window",
	app: "settings",
	wide: true,
	visible: true,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
};

function renderTabs(features: FeatureId[], inHost: boolean) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], features);
	const wrap = (node: ReactNode) => (
		<QueryClientProvider client={client}>
			{inHost ? (
				<AppHostContext.Provider value={host}>{node}</AppHostContext.Provider>
			) : (
				node
			)}
		</QueryClientProvider>
	);
	return render(wrap(<SettingsTabs current="signin" />));
}

describe("SettingsTabs", () => {
	it("is the strip of sections outside the native shell", () => {
		renderTabs(ALL, false);
		const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
		expect(tabs).toEqual([
			"Date, time & name",
			"Appearance & Dock",
			"This device",
			"Sign-in security",
			"Keys & tokens",
			"Names & DNS",
			"Tailscale",
			"Cloudflare",
			"Access by network",
			"Docker",
			"Backups",
			"Disks",
			"Boxes",
			"Updates",
			"Notifications",
			"Power & services",
			"Logs & audit",
			"Advanced",
			"About",
		]);
	});

	it("renders nothing inside a native app: the sidebar replaces it", () => {
		const { container } = renderTabs(ALL, true);
		expect(container.textContent).toBe("");
		expect(screen.queryByRole("tablist")).toBeNull();
	});

	it("keeps Appearance & Dock, without the desktop feature too", () => {
		renderTabs(["settings"], false);
		expect(screen.getByRole("tab", { name: "Appearance & Dock" })).toBeTruthy();
	});
});
