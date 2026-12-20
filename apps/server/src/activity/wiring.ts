import type { HostDrivers } from "@neo/host";
import type { Db } from "../db/open.js";
import type { MetricsService, Timers } from "../metrics/service.js";
import { ActivityCollector } from "./collector.js";
import {
	noteVersion,
	pollRecords,
	watchDocker,
	watchVm,
} from "./event-sources.js";
import { ActivityEvents } from "./events.js";
import { HardwareCollector } from "./hardware.js";
import { MetricStore } from "./metric-store.js";
import { ActivityService } from "./service.js";
import { ActivityStore } from "./store.js";

export interface ActivityWiringOptions {
	db: Db;
	host: HostDrivers;
	metrics: Pick<MetricsService, "snapshot">;
	/** Which sources exist: the Docker and machines features. */
	docker: boolean;
	machines: boolean;
	version: string;
	clock?: () => number;
	timers?: Timers;
	onError: (error: unknown) => void;
}

export interface ActivityWiring {
	service: ActivityService;
	/** Starts sampling and the event watchers (the app's `onReady`). */
	start(): void;
	/** Stops them (the app's `onClose`). */
	stop(): void;
}

/** Builds the Activity service from the host drivers and the database, with the event sources neo already has. */
export function createActivity(options: ActivityWiringOptions): ActivityWiring {
	const clock = options.clock ?? Date.now;
	const events = new ActivityEvents({
		db: options.db,
		clock,
		onError: options.onError,
	});
	const service = new ActivityService({
		collector: new ActivityCollector({
			activity: options.host.activity,
			docker: options.docker ? options.host.docker : undefined,
			vm: options.machines ? options.host.vm : undefined,
			clock,
		}),
		store: new ActivityStore({
			db: options.db,
			clock,
			onError: options.onError,
		}),
		events,
		hardware: {
			// power.read is asked of the helper once a round, and only while the helper answers (see HardwareCollector)
			collector: new HardwareCollector({
				hardware: options.host.hardware,
				helper: options.host.helper,
				clock,
			}),
			store: new MetricStore({
				db: options.db,
				clock,
				onError: options.onError,
			}),
		},
		host: () => options.metrics.snapshot().latest,
		facts: () => options.host.activity.facts(),
		poll: (now) => pollRecords(options.db, events, now),
		clock,
		timers: options.timers,
		onError: options.onError,
	});
	const stops: (() => void)[] = [];
	return {
		service,
		start() {
			try {
				noteVersion(options.db, events, options.version, clock());
			} catch (error) {
				options.onError(error);
			}
			if (options.docker)
				stops.push(watchDocker(options.host.docker, events, clock));
			if (options.machines) stops.push(watchVm(options.host.vm, events, clock));
			service.start();
		},
		stop() {
			service.stop();
			for (const stop of stops.splice(0)) stop();
		},
	};
}
