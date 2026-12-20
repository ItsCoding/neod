import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { AboutDialog } from "./AboutDialog";
import type { ProjectLinkId } from "./project-links";

const mocks = vi.hoisted(() => ({ health: vi.fn(), hostInfo: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		health: { get: { query: mocks.health } },
		host: { info: { query: mocks.hostInfo } },
	},
}));

function renderAbout(
	props: {
		links?: Record<ProjectLinkId, string>;
		go?: (href: string) => void;
	} = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const onOpenChange = vi.fn();
	const view = render(
		<QueryClientProvider client={queryClient}>
			<GoOverrideContext.Provider value={props.go ?? null}>
				<AboutDialog
					open
					onOpenChange={onOpenChange}
					{...(props.links ? { links: props.links } : {})}
				/>
			</GoOverrideContext.Provider>
		</QueryClientProvider>,
	);
	return { ...view, onOpenChange };
}

beforeEach(() => {
	mocks.health.mockReset().mockResolvedValue({ ok: true, version: "0.0.1" });
	mocks.hostInfo.mockReset().mockResolvedValue({
		hostname: "neo-host",
		os: "Debian 13",
		timeZone: "UTC",
	});
});

describe("About neod", () => {
	it("shows the neod version and the host with its operating system", async () => {
		renderAbout();
		const dialog = await screen.findByRole("dialog", { name: "About neod" });
		expect(await within(dialog).findByText("Version 0.0.1")).toBeTruthy();
		expect(
			await within(dialog).findByText("neo-host · Debian 13"),
		).toBeTruthy();
	});

	it("falls back to the browser's host name when host.info fails", async () => {
		mocks.hostInfo.mockRejectedValue(new Error("Internal error"));
		renderAbout();
		const dialog = await screen.findByRole("dialog", { name: "About neod" });
		expect(await within(dialog).findByText(location.hostname)).toBeTruthy();
	});

	it("says nothing about a version it does not know", async () => {
		mocks.health.mockRejectedValue(new Error("down"));
		renderAbout();
		const dialog = await screen.findByRole("dialog", { name: "About neod" });
		await within(dialog).findByText("neo-host · Debian 13");
		expect(within(dialog).queryByText(/^Version/)).toBeNull();
	});

	it("shows the commit a build carries and the licence (P-91)", async () => {
		mocks.health.mockResolvedValue({ ok: true, version: "1.0.0+3f9c2ab1" });
		renderAbout();
		const dialog = await screen.findByRole("dialog", { name: "About neod" });
		expect(await within(dialog).findByText("Version 1.0.0")).toBeTruthy();
		expect(within(dialog).getByText(/3f9c2ab/)).toBeTruthy();
		expect(within(dialog).getByText("Licence AGPL-3.0")).toBeTruthy();
	});

	it("hides every link while the project has no address, and shows the ones that have one", async () => {
		const first = renderAbout();
		await screen.findByText("Licence AGPL-3.0");
		expect(screen.queryByRole("list", { name: "Project links" })).toBeNull();
		first.unmount();

		renderAbout({
			links: {
				repository: "https://example.org/neo",
				documentation: "https://example.org/docs",
				issues: "",
				releaseNotes: "",
			},
		});
		const list = await screen.findByRole("list", { name: "Project links" });
		expect(
			within(list)
				.getAllByRole("link")
				.map((link) => [link.textContent, link.getAttribute("href")]),
		).toEqual([
			["Repository", "https://example.org/neo"],
			["Documentation", "https://example.org/docs"],
		]);
		expect(
			within(list)
				.getByRole("link", { name: "Repository" })
				.getAttribute("rel"),
		).toContain("noopener");
	});

	it("Check for updates goes to the updates page of Settings and closes the dialog", async () => {
		const go = vi.fn();
		const { onOpenChange } = renderAbout({ go });
		await userEvent.click(
			await screen.findByRole("button", { name: "Check for updates" }),
		);
		expect(go).toHaveBeenCalledWith("/settings/updates");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
