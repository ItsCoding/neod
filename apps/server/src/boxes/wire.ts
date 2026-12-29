import { readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectionLink,
	createBoxHelper,
	createMockDocker,
	createMockVm,
	createRemoteDocker,
	createRemoteVm,
	type HostDrivers,
	isCompositeVm,
} from "@neo/host";
import type { BoxId } from "@neo/shared";
import { NEO_UPDATE_PATHS } from "@neo/shared";
import { hashMachineId } from "../agent/ops.js";
import type { BoxesOptions } from "../context.js";
import type { Db } from "../db/open.js";
import { readDesktopPrefs } from "../desktop/prefs.js";
import { BoxDockerStore } from "../docker/offline-lists.js";
import { redact } from "../jobs/redact.js";
import type { LanParts } from "../lan/wire.js";
import { LookStore } from "../look/store.js";
import type { PanelPolicy } from "../panel-policy.js";
import type { SecretStore } from "../secrets/store.js";
import { BoxMachineStore } from "./machines.js";
import { mockTransportFor, seedMockBox } from "./mock.js";
import {
	DEFAULT_PACKAGES_DIR,
	ownUpdateRunning,
	packedRelease,
	runningRelease,
	signedBuild,
} from "./release.js";
import { BoxService, type BoxServiceDeps } from "./service.js";
import { dockerRangesFromEnv } from "./setup-script.js";
import { BoxStore } from "./store.js";

/** What the app keeps of the boxes module: the service and its start and stop. */
export interface BoxesParts {
	service: BoxService;
	start(): Promise<void>;
	stop(): Promise<void>;
}

const HOST = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The address a new box reaches this panel at: the origin of the page the owner is on, when it is one of the panel's own origins
 * and not a loopback name (a box cannot reach those), else the LAN address with the panel's port.
 */
export function panelBaseOf(
	origin: string | undefined,
	allowed: readonly string[],
	lan: string | null,
	port: number,
): string | null {
	if (origin && allowed.includes(origin)) {
		try {
			const url = new URL(origin);
			if (
				(url.protocol === "https:" || url.protocol === "http:") &&
				HOST.test(url.hostname) &&
				!LOOPBACK.has(url.hostname) &&
				url.pathname === "/"
			)
				return `${url.protocol}//${url.host}`;
		} catch {
			// not a URL: falls through to the LAN address
		}
	}
	return lan ? `http://${lan}:${port}` : null;
}

function ownMachineHash(): string | null {
	try {
		return hashMachineId(readFileSync("/etc/machine-id", "utf8"));
	} catch {
		return null;
	}
}

export function createBoxes(
	d: {
		db: Db;
		secrets: SecretStore;
		host: HostDrivers;
		clock: () => number;
		policy: PanelPolicy;
		port: number;
		version: string;
		lan?: Pick<LanParts, "service">;
		/** The machines whose move names a box: such a box is not removed (see `BoxServiceDeps.movesOn`). */
		movesOn?: BoxServiceDeps["movesOn"];
		expected?: BoxServiceDeps["expected"];
		/** A job that works on a machine of a box (see `BoxServiceDeps.machineWork`). */
		machineWork?: BoxServiceDeps["machineWork"];
		apps?: BoxServiceDeps["apps"];
		log: { warn(o: object, msg: string): void };
	},
	o: BoxesOptions = {},
): BoxesParts {
	const release = o.release ?? runningRelease() ?? d.version;
	const tmpDir = o.tmpDir ?? join(tmpdir(), "neo-boxes");
	const packagesDir =
		o.packagesDir ?? process.env.NEO_PACKAGES_DIR ?? DEFAULT_PACKAGES_DIR;
	const addresses = async (): Promise<string[]> =>
		(
			await Promise.all([
				d.host.addresses.lan().catch(() => null),
				d.host.addresses.tailscale().catch(() => null),
			])
		).filter((a): a is string => a !== null);
	let lan: string | null = null;
	const refresh = async (): Promise<void> => {
		lan = await d.host.addresses.lan().catch(() => null);
	};
	const machineId = ownMachineHash();
	const store = new BoxStore(d.db);
	const look = new LookStore(d.db, d.clock);
	// The machines of a box join the VM driver of the host (the composite) while its connection is kept; the last list of each box is
	// stored, so that a box that is away is still shown. A host that was not made by `createHost` has no composite and no machines on boxes.
	const vm = isCompositeVm(d.host.vm) ? d.host.vm : null;
	vm?.setOfflineStore(new BoxMachineStore(d.db, d.clock));
	vm?.setLog((message) => d.log.warn({}, message));
	// The Docker of a box joins `host.dockers` the same way, with its own stored lists.
	const { dockers } = d.host;
	dockers.setOfflineStore(new BoxDockerStore(d.db));
	dockers.setLog((message) => d.log.warn({}, message));
	// the machines and the Docker of the mock box (dev mode) are a mock host of their own, shared by all sessions of its
	// in-process agent
	const mockBoxVm = o.mock ? createMockVm({ seed: "box-2" }) : undefined;
	const mockBoxDocker = o.mock
		? createMockDocker({ seed: "box-2" })
		: undefined;
	const service = new BoxService({
		store,
		secrets: d.secrets,
		clock: d.clock,
		release,
		tmpDir,
		// the name the owner gave this server, in the panel only: its host name is what the network knows
		local: () => {
			const picked = look.local();
			return {
				name: picked.name ?? hostname(),
				address: lan ?? "",
				...(picked.color ? { color: picked.color } : {}),
			};
		},
		renameLocal: (input) => look.renameLocal(input, hostname()),
		regional: () => readDesktopPrefs(d.db).regional,
		transportFor:
			o.transportFor ??
			(o.mock
				? mockTransportFor({
						entry: o.mock.entry,
						release,
						vm: mockBoxVm,
						docker: mockBoxDocker,
						stackProjects: o.mock.stackProjects,
						offline: o.mock.offline,
					})
				: undefined),
		machinesOn: vm ? (id) => vm.known(id as BoxId).length : undefined,
		movesOn: d.movesOn,
		machineWork: d.machineWork,
		apps: d.apps,
		onRemoved: (id) => {
			vm?.detach(id as BoxId);
			dockers.detach(id as BoxId);
		},
		onConnection: (box, connection) => {
			const id = box.id as BoxId;
			const link = connectionLink(connection, box.name);
			const leaveDocker = dockers.attach(
				id,
				createRemoteDocker({
					connection,
					box: id,
					name: box.name,
					redact,
					log: (message) => d.log.warn({}, message),
				}),
				link,
			);
			if (!vm) return leaveDocker;
			const driver = createRemoteVm({ connection, box: id, local: d.host.vm });
			const leave = vm.attach(id, driver, link, createBoxHelper(connection));
			return () => {
				leaveDocker();
				leave();
				void driver.dispose();
			};
		},
		timing: o.timing,
		update: {
			// the signed build this server kept when it was installed by the self-update: what a box on another release is sent
			source:
				o.update?.source ??
				(() =>
					signedBuild({
						kept: () => d.host.helper.call("neo.update.kept", {}),
						keptDir: NEO_UPDATE_PATHS.kept,
						version: release,
					})),
			ownUpdateRunning:
				o.update?.ownUpdateRunning ??
				(() => ownUpdateRunning(NEO_UPDATE_PATHS.status)),
			sourceWaitMs: o.update?.sourceWaitMs,
			waitMs: o.update?.waitMs,
			pollMs: o.update?.pollMs,
		},
		wake: d.lan
			? async (mac, name) => {
					try {
						d.lan?.service.add({ name, mac });
					} catch {
						// already in the list (or the list is full): waking it is what matters, and it says if it cannot
					}
					await d.lan?.service.wake(mac);
				}
			: undefined,
		adoption: {
			panelBase: (origin) =>
				panelBaseOf(origin, d.policy.allowedOrigins(), lan, d.port),
			panelAddresses: async () => {
				await refresh();
				return addresses();
			},
			release: () => packedRelease({ dir: packagesDir, version: release }),
			self: () => ({ machineId, addresses: lan ? [lan] : [] }),
			dockerRanges: () => dockerRangesFromEnv(process.env),
		},
		log: d.log,
	});
	return {
		service,
		async start() {
			await refresh();
			if (o.mock) seedMockBox(store, d.secrets, d.clock());
			await service.start();
		},
		stop: () => service.stop(),
	};
}
