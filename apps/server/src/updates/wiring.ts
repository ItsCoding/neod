import type { HelperClient, MockApt } from "@neo/host";
import type { RebootImpact } from "@neo/shared";
import type { Db } from "../db/open.js";
import type { DockerServices } from "../docker/services.js";
import type { MachineService } from "../machines/service.js";
import { type AptFiles, realAptFiles } from "./apt/files.js";
import { AptService } from "./apt/service.js";

/** Settings > Updates and Maintenance: the apt service. The image update policy is auto-update now (`autoupdate/`). */
export interface UpdatesServices {
	apt: AptService;
}

const hasMockApt = (helper: object): helper is { apt: MockApt } =>
	typeof (helper as { apt?: { call?: unknown } }).apt?.call === "function";

/** The files of the mock host: what the mock helper's units "left behind", not the machine neo happens to run on. */
const mockFiles = (apt: MockApt): AptFiles => ({
	...realAptFiles(),
	rebootRequired: () => ({
		required: apt.rebootPackages().length > 0,
		packages: apt.rebootPackages(),
	}),
	securityState: () => ({ enabled: apt.securityEnabled(), byNeo: true }),
	unattendedInstalled: () => apt.securityEnabled(),
	unattendedLog: () => null,
	listsChangedAt: () => null,
	// never the kernels of the machine neo happens to run on
	kernelRelease: () => apt.kernelRelease(),
	newerKernel: () => null,
});

export interface UpdatesOptions {
	db: Db;
	helper: HelperClient;
	clock: () => number;
	machines?: MachineService;
	docker?: DockerServices;
	onError: (what: string, error: unknown) => void;
	/** A host apt upgrade succeeded (Maintenance scans the host again). */
	onHostUpgraded?: () => void;
	/** Preboot encryption: the reboot guard and the note of the reboot dialog (preboot-host/guard.ts). */
	rebootGuard?: () => Promise<string | null>;
	rebootNotes?: () => Promise<string[]>;
	/** A reason no package may be upgraded now (a hardware check runs on this box), or null. */
	startBlocked?: () => string | null;
}

export function createUpdates(o: UpdatesOptions): UpdatesServices {
	const impact = async (): Promise<RebootImpact> => ({
		machines: (o.machines?.list() ?? [])
			// a reboot of this server does not touch the machines of another box
			.filter((m) => (m.box ?? "local") === "local")
			.filter((m) => m.state === "running" || m.state === "paused")
			.map((m) => m.name)
			.sort(),
		containers: o.docker
			? (await o.docker.containers.list(false).catch(() => [])).length
			: 0,
	});
	const apt = new AptService({
		db: o.db,
		helper: o.helper,
		clock: o.clock,
		impact,
		onError: o.onError,
		...(o.rebootGuard ? { rebootGuard: o.rebootGuard } : {}),
		...(o.rebootNotes ? { rebootNotes: o.rebootNotes } : {}),
		...(o.onHostUpgraded ? { onUpgraded: o.onHostUpgraded } : {}),
		...(o.startBlocked ? { startBlocked: o.startBlocked } : {}),
		...(hasMockApt(o.helper) ? { files: mockFiles(o.helper.apt) } : {}),
	});
	return { apt };
}
