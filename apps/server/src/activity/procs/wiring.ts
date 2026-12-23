import type { HostDrivers } from "@neo/host";
import type { StorageService } from "../../storage/service.js";
import type { ActivityService } from "../service.js";
import { ProcessOverview } from "./overview.js";
import { ProcessSampler, type SamplerTimers } from "./sampler.js";

export interface ProcessOverviewOptions {
	host: Pick<HostDrivers, "helper" | "docker" | "activity">;
	/** Whether the Docker feature is on: without it containers keep their ids. */
	docker: boolean;
	/** The shares and their probes; absent on a panel without NAS shares. */
	storage?: Partial<Pick<StorageService, "shareNames" | "onShareCheck">>;
	/**
	 * Its latest snapshot gives the network of containers and machines. While the overview is watched it is subscribed to,
	 * which puts it on its faster rounds.
	 */
	activity?: Pick<ActivityService, "snapshot" | "subscribe">;
	clock: () => number;
	/** For a test on its own clock. */
	monotonic?: () => number;
	timers?: SamplerTimers;
	onError: (error: unknown) => void;
}

/** The process overview over this host: `start` at the app's `onReady`, `stop` at its `onClose`. */
export function createProcessOverview(
	options: ProcessOverviewOptions,
): ProcessOverview {
	const { host, storage, activity } = options;
	const sampler = new ProcessSampler({
		helper: host.helper,
		clock: options.clock,
		monotonic: options.monotonic,
		timers: options.timers,
		onError: options.onError,
		shares: () => storage?.shareNames?.() ?? [],
		nfsTables: () => host.activity.nfsTables(),
		containers: options.docker ? () => host.docker.containers() : undefined,
		appNetwork: () => {
			const networks = new Map<string, { rxBps: number; txBps: number }>();
			for (const row of activity?.snapshot()?.rows ?? []) {
				const net = { rxBps: row.netRxBps, txBps: row.netTxBps };
				if (row.kind === "container") networks.set(`container:${row.key}`, net);
				else if (row.kind === "vm") networks.set(`vm:${row.name}`, net);
			}
			return networks;
		},
		followNetwork: activity && (() => activity.subscribe(() => {})),
	});
	storage?.onShareCheck?.((name) => sampler.shareChecked(name));
	return new ProcessOverview({ sampler, timers: options.timers });
}
