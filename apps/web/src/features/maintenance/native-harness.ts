// Shared set-up of the tests that render Maintenance inside the native shell (a window on a desktop, an app on the phone):
// the mocked tRPC client and the answers a host with a few targets gives. A test file mocks the client with
// `vi.mock("@/lib/trpc", async () => ({ trpcClient: (await import("./native-harness")).api }))`.
import { DEFAULT_AUTO_UPDATE } from "@neo/shared";
import { type Mock, vi } from "vitest";
import {
	changelogStatus,
	ENROL_ROW,
	HOST_ROW,
	IMAGE_ROW,
	image,
	NEO_ROW,
	NOW,
	run,
	STOPPED_ROW,
	scanStatus,
	status,
	VM_ROW,
} from "./test-fixtures";

// typed as vitest's `Mock`, so the declaration of `api` can name it
const fn = (): Mock => vi.fn();

export const api = {
	auth: { confirm: { mutate: fn() } },
	features: { list: { query: fn() } },
	host: { info: { query: fn() } },
	machines: { power: { mutate: fn() } },
	docker: { images: { list: { query: fn() }, update: { mutate: fn() } } },
	jobs: { watch: { subscribe: fn() }, logTail: { subscribe: fn() } },
	maintenance: {
		overview: { query: fn() },
		status: { query: fn() },
		badge: { query: fn() },
		runs: { query: fn() },
		checkAll: { mutate: fn() },
		vm: { collect: { mutate: fn() }, upgrade: { mutate: fn() } },
		changelogs: {
			status: { query: fn() },
			list: { query: fn() },
			groups: { query: fn() },
			estimate: { query: fn() },
			run: { mutate: fn() },
		},
		scan: { status: { query: fn() }, run: { mutate: fn() } },
		vulns: {
			list: { query: fn() },
			detail: { query: fn() },
			ignore: { mutate: fn() },
			unignore: { mutate: fn() },
		},
	},
	autoUpdate: {
		items: { query: fn() },
		runs: { query: fn() },
		run: { query: fn() },
		mounts: { query: fn() },
		vmSudo: { query: fn() },
		checkVmSudo: { mutate: fn() },
		setDefaults: { mutate: fn() },
		setItem: { mutate: fn() },
		releaseHold: { mutate: fn() },
		markSeen: { mutate: fn() },
	},
	updates: {
		apt: {
			status: { query: fn() },
			upgrade: { mutate: fn() },
			runs: { query: fn() },
			run: { query: fn() },
			rebootImpact: { query: fn() },
			reboot: { mutate: fn() },
		},
	},
};

function reset(group: object) {
	for (const value of Object.values(group)) {
		if (typeof (value as { mockReset?: unknown }).mockReset === "function")
			(value as { mockReset: () => void }).mockReset();
		else if (typeof value === "object" && value) reset(value);
	}
}

/** The features a host with Maintenance on has (the shell needs a few apps around it). */
export const FEATURES = [
	"home",
	"updates",
	"docker",
	"machines",
	"terminal",
	"settings",
] as const;

/** Resets every mock and gives the answers of a host with four targets and nothing waiting in the background. */
export function resetApi(rows = [HOST_ROW, VM_ROW, IMAGE_ROW, NEO_ROW]) {
	reset(api);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		os: "Debian",
		timeZone: "UTC",
	});
	api.maintenance.overview.query.mockResolvedValue(rows);
	api.maintenance.status.query.mockResolvedValue({
		checking: false,
		checkedAt: NOW - 120_000,
	});
	api.maintenance.badge.query.mockResolvedValue({ security: 2, vulns: 1 });
	api.maintenance.runs.query.mockResolvedValue([]);
	api.maintenance.changelogs.groups.query.mockResolvedValue([]);
	api.maintenance.changelogs.status.query.mockResolvedValue(changelogStatus());
	api.maintenance.scan.status.query.mockResolvedValue(scanStatus());
	api.maintenance.changelogs.list.query.mockResolvedValue([]);
	api.maintenance.vulns.list.query.mockResolvedValue({
		groups: ["public", "public-access", "lan", "tailnet", "internal"].map(
			(tier) => ({ tier, rows: [] }),
		),
		fixedSince: [],
	});
	api.updates.apt.status.query.mockResolvedValue(status());
	api.updates.apt.runs.query.mockResolvedValue([run()]);
	api.updates.apt.rebootImpact.query.mockResolvedValue({
		machines: ["web-vm"],
		containers: 4,
	});
	api.docker.images.list.query.mockResolvedValue([image()]);
	// auto-update has no item until a test gives it one
	api.autoUpdate.items.query.mockResolvedValue({
		defaults: DEFAULT_AUTO_UPDATE,
		items: [],
	});
	api.autoUpdate.runs.query.mockResolvedValue([]);
	api.autoUpdate.mounts.query.mockResolvedValue({
		backup: { ok: true },
		mounts: [],
	});
}

export { ENROL_ROW, STOPPED_ROW };
