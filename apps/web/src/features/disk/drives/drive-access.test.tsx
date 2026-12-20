import { APP_IDS, type Drive, type DrivePartition } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { DriveCard } from "./DriveCard";

// The drive operations follow the Settings row of the access policy (the server's map). Where this network may only look at
// Settings, the Drives buttons are disabled and say why (the sentence the server would answer with); the server still judges every call.

const api = vi.hoisted(() => ({
	access: { mine: { query: vi.fn() } },
	disk: {
		drive: {
			mount: { mutate: vi.fn() },
			unmount: { mutate: vi.fn() },
			eject: { mutate: vi.fn() },
			format: { mutate: vi.fn() },
			partition: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const GB = 1e9;
const part: DrivePartition = {
	path: "/dev/sdc1",
	number: 1,
	start: 1_048_576,
	sizeBytes: 31 * GB,
	fsType: "exfat",
	label: "TRAVEL",
	uuid: null,
	mountpoints: [],
	usedBytes: null,
	use: [],
};
const STICK: Drive = {
	id: "sandisk",
	path: "/dev/sdc",
	model: "Ultra Fit",
	vendor: "SanDisk",
	serial: "4C",
	bus: "usb",
	sizeBytes: 32 * GB,
	removable: true,
	readOnly: false,
	table: "gpt",
	partitions: [part],
	use: [],
	changeable: true,
	lockedReason: null,
};

const mine = (settings: string, network = "tailscale") => ({
	network,
	ip: "100.64.0.7",
	levels: {
		...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
		settings,
		// Activity stays full: the page's own row is not what the drive buttons follow
		activity: "full",
	},
	totpEnrolled: false,
	unlocks: [],
});

function show() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<AccessProvider>
					<DriveCard drive={STICK} formats={["ext4", "exfat"]} />
				</AccessProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const NAMES = [
	"Mount sdc1",
	"Eject sdc",
	"Format sdc",
	"Partition sdc",
	"Format sdc1",
];
const button = (name: string) => screen.getByRole("button", { name });
/** A button that carries a reason is `aria-disabled` (it stays focusable, so the reason can be read); a plain one is `disabled`. */
const off = (name: string) => {
	const b = button(name) as HTMLButtonElement;
	return b.disabled || b.getAttribute("aria-disabled") === "true";
};

beforeEach(() => {
	vi.resetAllMocks();
});

describe("Drives buttons and the Settings row", () => {
	it("are disabled with the refusal sentence where Settings is view only", async () => {
		api.access.mine.query.mockResolvedValue(mine("view"));
		show();
		await screen.findByText(/Ultra Fit/, { selector: ".card-title" });
		for (const name of NAMES) expect(off(name), name).toBe(true);
		// the reason is the sentence the server answers with, shown as the button's tooltip text and to screen readers
		expect(
			(
				await screen.findAllByText(
					"Settings and system is view only from Tailscale. Changes need your LAN.",
				)
			).length,
		).toBeGreaterThan(0);
	});

	it("stay enabled where Settings may be changed", async () => {
		api.access.mine.query.mockResolvedValue(mine("full"));
		show();
		await screen.findByText(/Ultra Fit/, { selector: ".card-title" });
		for (const name of NAMES) expect(off(name), name).toBe(false);
		expect(screen.queryByText(/is view only from/)).toBeNull();
	});

	it("are not blocked by a view only Activity row while Settings may be changed", async () => {
		const answer = mine("full");
		api.access.mine.query.mockResolvedValue({
			...answer,
			levels: { ...answer.levels, activity: "view" },
		});
		show();
		await screen.findByText(/Ultra Fit/, { selector: ".card-title" });
		expect(off("Format sdc")).toBe(false);
	});
});
