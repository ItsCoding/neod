import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Db } from "../db/open.js";
import { type EngineResult, runEngine, SPEED_HOST } from "./engine.js";
import { coloOf } from "./locations.js";
import { runMockEngine } from "./mock-engine.js";
import { startBurst } from "./ping-burst.js";
import { type EngineRun, SpeedtestService } from "./service.js";
import { SpeedtestStore } from "./store.js";

/** What the app keeps of the speed test: the service and its start and stop. */
export interface SpeedtestParts {
	service: SpeedtestService;
	start(): void;
	stop(): void;
}

export interface SpeedtestOptions {
	/** The mock host measures nothing: a fake run of about ten seconds, no packet leaves the machine. */
	mock?: boolean;
	/**
	 * The real host measures against Cloudflare. Only main.ts opts in: without `real`, `mock` or `engine` (tests, scripts) a run
	 * ends at once as failed and nothing is fetched or spawned.
	 */
	real?: boolean;
	/** Replaces the engine altogether (tests). */
	engine?: EngineRun;
	setTimer?: typeof setInterval;
	clearTimer?: typeof clearInterval;
}

/** The edge the mock host reports: no list is fetched. */
const MOCK_COLO = {
	iata: "FRA",
	city: "Frankfurt-am-Main",
	lat: 50.026402,
	lon: 8.54313,
};

/** What an app that did not opt in to measuring stores for a run: nothing was measured. */
const INERT_RESULT: EngineResult = {
	status: "failed",
	error: "This host does not measure",
	downBps: null,
	upBps: null,
	latencyMs: null,
	jitterMs: null,
	latencyDownMs: null,
	jitterDownMs: null,
	latencyUpMs: null,
	jitterUpMs: null,
	loss: null,
	lossReason: null,
	ipVersion: null,
	colo: null,
	city: null,
	country: null,
	asn: null,
	publicIp: null,
	clientLat: null,
	clientLon: null,
	bytesDown: null,
	bytesUp: null,
	scores: null,
	points: null,
};

export function createSpeedtest(
	d: {
		db: Db;
		clock: () => number;
		internet: () => "up" | "down" | "unknown" | undefined;
		gate: () => boolean;
		onError: (what: string, error: unknown) => void;
	},
	o: SpeedtestOptions = {},
): SpeedtestParts {
	const engine: EngineRun =
		o.engine ??
		(o.mock
			? (deps) => runMockEngine(deps)
			: o.real
				? (deps) =>
						runEngine({
							...deps,
							fetch: (input, init) => fetch(input, init),
							baseUrl: SPEED_HOST,
							now: () => performance.now(),
							burst: startBurst,
						})
				: async () => INERT_RESULT);
	const store = new SpeedtestStore(d.db, d.clock);
	const service = new SpeedtestService({
		store,
		clock: d.clock,
		engine,
		colo:
			o.mock && !o.engine
				? async () => MOCK_COLO
				: o.real && !o.engine
					? (iata) =>
							coloOf(iata, {
								db: d.db,
								clock: d.clock,
								fetch: (input, init) => fetch(input, init),
								baseUrl: SPEED_HOST,
							})
					: async () => null,
		internet: d.internet,
		gate: d.gate,
		setTimer: o.setTimer,
		clearTimer: o.clearTimer,
		onError: d.onError,
		newId: () => randomBytes(6).toString("hex"),
	});
	return {
		service,
		start: () => service.start(),
		stop: () => service.stop(),
	};
}
