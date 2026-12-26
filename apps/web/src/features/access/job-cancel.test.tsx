// The buttons that cancel a job: they go by the level of the job's own app, and where this network may not, the sentence of the
// refused call stands in their place.
import { APP_IDS, type Level, refusalMessage } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ICloudRunPanel } from "@/features/backups/icloud/RunPanel";
import { BoxLost } from "@/features/docker/stack-box";
import { UrlPanel } from "@/features/machines/library/UrlPanel";

const levels = vi.hoisted(() => ({ now: {} as Record<string, Level> }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ network: "tailscale", levels: levels.now }),
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (call: () => unknown) => call(),
	isConfirmCancelled: () => false,
}));
vi.mock("@/lib/use-watch-job", () => ({
	isJobFinal: () => false,
	useWatchJob: (id: string | null) => ({
		job: id
			? { id, state: "running", progress: 10, message: "", steps: [] }
			: null,
		linkError: null,
	}),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
		iso: { download: { mutate: async () => ({ jobId: "job000000001" }) } },
		jobs: { cancel: { mutate: vi.fn() } },
		backups: {
			icloud: {
				view: {
					query: async () => ({
						active: {
							jobId: "job000000002",
							kind: "sync",
							steps: [],
							retryAt: null,
							progress: null,
							lines: [],
							needsCode: false,
						},
					}),
				},
			},
		},
	},
}));

/** Every app full but `app`, which is at `level`. */
function setLevels(app?: string, level: Level = "view") {
	levels.now = Object.fromEntries(
		APP_IDS.map((id) => [id, id === app ? level : "full"]),
	);
}
beforeEach(() => setLevels());

function page(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);
}
const button = (name: string) => screen.queryByRole("button", { name });

describe("cancelling a job", () => {
	it("a deploy on another computer goes by Docker", () => {
		setLevels("docker");
		page(<BoxLost box="second" jobId="job000000003" />);
		expect(button("Cancel the deploy")).toBeNull();
		expect(
			screen.getByText(refusalMessage("docker", "tailscale", "view")),
		).toBeTruthy();
	});

	it("is offered where the job's own app is full and Activity is at view", () => {
		setLevels("activity");
		page(<BoxLost box="second" jobId="job000000003" />);
		expect(button("Cancel the deploy")).toBeTruthy();
	});

	it("an iCloud run goes by Settings", async () => {
		setLevels("settings");
		page(<ICloudRunPanel />);
		expect(
			await screen.findByText(refusalMessage("settings", "tailscale", "view")),
		).toBeTruthy();
		expect(button("Stop")).toBeNull();
	});

	it("a download into the library goes by Virtual machines", async () => {
		setLevels("machines");
		page(<UrlPanel onDone={() => {}} />);
		fireEvent.change(screen.getByLabelText("Address"), {
			target: { value: "https://example.org/a.iso" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Download" }));
		expect(
			await screen.findByText(refusalMessage("machines", "tailscale", "view")),
		).toBeTruthy();
		expect(button("Cancel download")).toBeNull();
	});
});
