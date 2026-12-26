// What a page shows where this network may only look: one line in place of what takes full access, and no call for it.
import { APP_IDS, type Level, type StackDetail, WITHHELD } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ImageSettingsTab } from "@/features/docker/images/ImageSettingsTab";
import { ComposeTab } from "@/features/docker/stack/ComposeTab";
import { EnvTab } from "@/features/docker/stack/EnvTab";
import { ExportDialog } from "@/features/machines/detail/ExportDialog";
import { detailOf, HAOS } from "@/features/machines/test-fixtures";
import { tailscaleStatus } from "@/features/settings/network/fixtures";
import { TailscaleCard } from "@/features/settings/network/TailscaleCard";

const level = vi.hoisted(() => ({ now: "view" as Level }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({
		network: "tailscale",
		levels: Object.fromEntries(APP_IDS.map((app) => [app, level.now])),
	}),
}));

const api = vi.hoisted(() => ({
	compose: vi.fn(),
	revisions: vi.fn(),
	env: vi.fn(),
	exports: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		features: { list: { query: async () => [] } },
		iso: { nas: { get: { query: async () => ({ mount: null }) } } },
		machines: { exports: { list: { query: api.exports } } },
		network: { tailscale: { setRoutes: { mutate: vi.fn() } } },
		stacks: {
			compose: { get: { query: api.compose } },
			revisions: { query: api.revisions },
			env: { list: { query: api.env } },
		},
	},
}));

const stack = {
	id: "abcdefghijkl",
	name: "web",
	source: "inline",
	sourceSpec: { kind: "inline" },
	composeFile: "/srv/stacks/web/compose.yaml",
	approval: null,
} as unknown as StackDetail;

function page(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{ui}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	level.now = "view";
	api.compose.mockReset();
	api.revisions.mockReset().mockResolvedValue([
		{
			rev: 2,
			at: 1,
			trigger: "manual",
			message: "Second",
			result: "succeeded",
		},
		{ rev: 1, at: 0, trigger: "create", message: "First", result: "succeeded" },
	]);
	api.env.mockReset().mockResolvedValue({
		vars: [
			{
				key: "GREETING",
				kind: "plain",
				value: WITHHELD,
				withheld: true,
				origin: "neo",
				usedBy: ["web"],
				updatedAt: 1,
			},
		],
		missing: [],
		unused: [],
		dirty: false,
	});
	api.exports
		.mockReset()
		.mockResolvedValue([{ file: "vm-1.qcow2", sizeBytes: 1024, createdAt: 1 }]);
});

describe("an app at view", () => {
	it("shows a stack's history without asking for the compose file", async () => {
		page(<ComposeTab stack={stack} />);
		expect(
			screen.getByText(/compose file.*shown only with full access/),
		).toBeTruthy();
		expect(await screen.findByText("First")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Compare" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Rollback" })).toBeNull();
		expect(api.compose).not.toHaveBeenCalled();
	});

	it("lists variables by name and offers no value to copy or edit", async () => {
		page(<EnvTab stack={stack} />);
		expect(
			await screen.findByText("Values are shown only with full access."),
		).toBeTruthy();
		expect(screen.getAllByText("GREETING").length).toBeGreaterThan(0);
		expect(screen.queryByText("(empty)")).toBeNull();
		// the stand-in the server sends is not shown as a value
		expect(screen.queryByText(WITHHELD)).toBeNull();
	});

	it("names the build args and keeps their values closed", () => {
		page(
			<ImageSettingsTab
				project={{
					id: "p1",
					name: "built",
					dockerfile: "Dockerfile",
					buildArgs: { API_KEY: WITHHELD },
					withheld: true,
					createdAt: 1,
					updatedAt: 1,
					latest: null,
					baseImage: null,
					staleStacks: [],
				}}
			/>,
		);
		expect(
			screen.getByText("Their values are shown only with full access."),
		).toBeTruthy();
		expect(screen.getByLabelText("Build arg value 1")).toHaveProperty(
			"disabled",
			true,
		);
		expect(screen.getByLabelText("Build arg value 1")).toHaveProperty(
			"value",
			"",
		);
	});

	it("says why there is no Tailscale login link", () => {
		page(
			<TailscaleCard
				status={tailscaleStatus({ backend: "needs-login", authUrl: null })}
			/>,
		);
		expect(
			screen.getByText("The login link is shown only with full access."),
		).toBeTruthy();
	});

	it("names a machine's exports without a download", async () => {
		page(<ExportDialog machine={detailOf(HAOS)} onClose={() => {}} />);
		expect(await screen.findByText("vm-1.qcow2")).toBeTruthy();
		expect(
			screen.getByText("Downloads are given only with full access."),
		).toBeTruthy();
		expect(screen.queryByRole("link", { name: "vm-1.qcow2" })).toBeNull();
	});
});

describe("an app at full", () => {
	beforeEach(() => {
		level.now = "full";
	});

	it("keeps the download of an export", async () => {
		page(<ExportDialog machine={detailOf(HAOS)} onClose={() => {}} />);
		const link = await screen.findByRole("link", { name: "vm-1.qcow2" });
		expect(link.getAttribute("href")).toBe("/download/export/vm-1.qcow2");
	});

	it("asks for the compose file", () => {
		api.compose.mockReturnValue(new Promise(() => {}));
		page(<ComposeTab stack={stack} />);
		expect(api.compose).toHaveBeenCalledWith({ name: "web" });
		expect(screen.queryByText(/shown only with full access/)).toBeNull();
	});
});
