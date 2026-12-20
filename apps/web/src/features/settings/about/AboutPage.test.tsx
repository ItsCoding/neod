import { repoUrl } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AboutPage } from "./AboutPage";

const mocks = vi.hoisted(() => ({ hostInfo: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
	},
}));

function renderWith(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
	);
}

const host = (neoVersion: string) => ({
	hostname: "neo-host",
	os: "Debian GNU/Linux 13 (trixie)",
	kernel: "6.12.0-amd64",
	uptimeSeconds: 3_600,
	neoVersion,
	timeZone: "UTC",
});

describe("Settings > About", () => {
	beforeEach(() => {
		mocks.hostInfo.mockReset();
	});

	it("names the version, the licence and the source of a release", async () => {
		mocks.hostInfo.mockResolvedValue(host("1.0.0"));
		renderWith(<AboutPage />);
		const about = await screen.findByRole("region", { name: "About neod" });
		expect(within(about).getByText("1.0.0")).toBeTruthy();
		expect(within(about).getByText("GNU AGPL v3 or later")).toBeTruthy();
		const source = within(about).getByRole("link", { name: /tree\/v1\.0\.0/ });
		expect(source.getAttribute("href")).toBe(`${repoUrl()}/tree/v1.0.0`);
	});

	it("links a development build to its commit", async () => {
		mocks.hostInfo.mockResolvedValue(host("0.0.0-abc1234-dirty"));
		renderWith(<AboutPage />);
		const about = await screen.findByRole("region", { name: "About neod" });
		expect(
			within(about)
				.getByRole("link", { name: /commit\/abc1234/ })
				.getAttribute("href"),
		).toBe(`${repoUrl()}/commit/abc1234`);
	});

	it("links the licence, the third-party notices and the docs", async () => {
		mocks.hostInfo.mockResolvedValue(host("1.0.0"));
		renderWith(<AboutPage />);
		const documents = await screen.findByRole("region", { name: "Documents" });
		expect(
			within(documents)
				.getByRole("link", { name: /Licence text/ })
				.getAttribute("href"),
		).toBe("/LICENSE");
		expect(
			within(documents)
				.getByRole("link", { name: "Third-party notices" })
				.getAttribute("href"),
		).toBe("/THIRD-PARTY-NOTICES.md");
		expect(
			within(documents).getByRole("link", { name: "Documentation" }),
		).toBeTruthy();
	});
});
