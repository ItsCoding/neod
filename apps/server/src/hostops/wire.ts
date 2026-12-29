import { hostname } from "node:os";
import {
	type BoxConnection,
	createBoxHelper,
	type HelperClient,
	type HostDrivers,
	isCompositeVm,
} from "@neo/host";
import {
	type AttentionItem,
	type BoxId,
	type BoxView,
	type EncryptionStatus,
	type KernelHold,
	kernelHoldText,
	NeoError,
	type Network,
	OpsFacts,
	type OpsServiceId,
	type PowerNote,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	machineWorkText,
	type RestartGate,
	type RestartSource,
} from "../host-settings/gate.js";
import type { JobService } from "../jobs/service.js";
import { stopMachinesOf } from "../machines/stop-all.js";
import { AuditPruner } from "./audit-prune.js";
import { AuditReader } from "./audit-reader.js";
import type { BoxExpectations } from "./expect.js";
import { HostFacts } from "./facts.js";
import { JournalReader } from "./journal.js";
import { attachServiceNotify, type ServiceNotifyOptions } from "./notify.js";
import { type PowerDeps, PowerService } from "./power.js";
import type { LockFacts } from "./rules.js";
import { OpsServices } from "./services.js";
import { type Wanted, wantedOn } from "./wanted.js";

// Settings > Power & services, put together from what the rest of neod knows. Everything here only looks; the orders go through
// `PowerService` and `OpsServices`.

/** After neod was told to restart, how long new work stays held back should it not happen. */
const HOLD_AFTER_MS = 60_000;
/** A box that was away and answers again is asked for its start at once; this is for one that never went. */
const EXPECT_TICK_MS = 30_000;
/** So long may libvirt take to say anything. */
const LIBVIRT_MS = 10_000;

type MachineSource = Parameters<typeof stopMachinesOf>[0] & {
	originals: { list(): { fromBox: string; toBox: string; state: string }[] };
	/** A machine something is done on: for this server one on any computer, as neod does it; for a box one there. */
	busyWith(box: BoxId): string | null;
};

export interface HostOpsParts {
	db: Db;
	clock: () => number;
	host: Pick<HostDrivers, "helper" | "opsFacts" | "docker" | "dockers" | "vm">;
	/** What the owner calls this server. */
	name(): string;
	boxes?: {
		list(): BoxView[];
		connection(id: string): BoxConnection;
		onChange(callback: () => void): () => void;
	};
	/** Whether a box is being updated to the release of this server. */
	updating(box: BoxId): boolean;
	expect: BoxExpectations;
	jobs: JobService;
	gate: RestartGate;
	/** What a stop would cut that is no job (`workSources`), without the machines. */
	work: readonly RestartSource[];
	assistantAnswers(): boolean;
	aptBusy(): boolean;
	neoUpdating(): boolean;
	/** A hardware check runs there. */
	hwcheck(box: BoxId): boolean;
	machines?: MachineSource;
	docker: boolean;
	/** The encryption of the system disk; null on a plain host. Throws when an encrypted one does not say. */
	encryption(): Promise<EncryptionStatus | null>;
	/** The older lock of neod's own data asks for a password after the start. */
	stateLocked(): boolean;
	/** The panel's address with a name; null without one. */
	page(): string | null;
	/** Why this server must not be restarted now because of the password it asks for. */
	unlockProblem(): Promise<string | null>;
	/** What is armed for the next start, a sentence each. */
	rebootNotes(): Promise<string[]>;
	/** What stands about a kernel that must not be started, or cannot be judged. */
	kernelHold(): KernelHold | null;
	dataDisks(): number;
	hidden: ReadonlySet<OpsServiceId>;
	/** Whether a service of this server should run (`wantedHere`). */
	wanted(service: OpsServiceId): Wanted;
	restartTunnel: (() => Promise<void>) | null;
	notify: ServiceNotifyOptions["notify"];
	/** The ids of the owners in the audit rows. */
	owners(): string[];
	networkOf(ip: string): Network;
	onError(what: string, error: unknown): void;
	timing?: PowerDeps["timing"];
}

export interface HostOps {
	power: PowerService;
	services: OpsServices;
	journal: JournalReader;
	audit: AuditReader;
	/** How long the audit rows are kept. */
	retention: AuditPruner;
	attention(): AttentionItem[];
	start(): Promise<void>;
	stop(): void;
}

/** This server where no box can be added (a feature is off): the one row the services need of it. */
const alone = (name: string): BoxView => ({
	id: "local",
	name,
	color: "blue",
	address: "",
	link: "online",
	since: 0,
	reason: null,
	release: null,
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: null,
	terminalEnabled: false,
	canWake: false,
});

/** What the unlock environment offers, in the words of the dialog. */
async function lockOf(p: HostOpsParts): Promise<LockFacts | null> {
	const page = p.page();
	try {
		const status = await p.encryption();
		if (status?.configured)
			return {
				node: status.tailscale === "host" ? `${hostname()}-unlock` : null,
				sshPort: status.sshLogins > 0 ? status.sshPort : null,
				page,
				recoveryUnseen: status.recoveryKeyUnseen,
			};
	} catch {
		// encrypted, and it does not say how it is unlocked: only what is certain
		return { node: null, sshPort: null, page: null, recoveryUnseen: false };
	}
	// the older lock comes after the start of the host, whose own Tailscale runs then
	return p.stateLocked()
		? { node: hostname(), sshPort: null, page, recoveryUnseen: false }
		: null;
}

export function createHostOps(p: HostOpsParts): HostOps {
	const boxes = (): BoxView[] => p.boxes?.list() ?? [alone(p.name())];
	const connection = (box: BoxId): BoxConnection => {
		if (!p.boxes) throw new NeoError("NOT_FOUND", "There is no such box");
		return p.boxes.connection(box);
	};
	const helper = (box: BoxId): Pick<HelperClient, "call"> =>
		box === "local" ? p.host.helper : createBoxHelper(connection(box));
	const facts = new HostFacts(async (box) => {
		if (box !== "local")
			return OpsFacts.parse(await connection(box).request("ops.facts", {}));
		if (!p.host.opsFacts)
			throw new NeoError("UNAVAILABLE", "This host does not tell its state");
		return p.host.opsFacts();
	});

	const nameOf = (box: BoxId) =>
		boxes().find((b) => b.id === box)?.name ?? "The box";
	/** What is under way on a computer that is neither a job nor root work. */
	const work: PowerDeps["work"] = (box, sees) => {
		const moves = (p.machines?.originals.list() ?? []).filter(
			(m) => m.state !== "kept" && [m.fromBox, m.toBox].includes(box),
		);
		const found: (string | null)[] = [
			moves.length > 0
				? "A machine is being moved. Wait until that is done"
				: null,
			p.hwcheck(box)
				? `A hardware check is running on ${box === "local" ? "this server" : nameOf(box)}. Wait until it is over, or cancel it`
				: null,
		];
		if (box === "local")
			found.push(
				p.gate.work(),
				...p.work.map((source) => source(sees)),
				p.aptBusy()
					? "Packages of this server are being installed. Wait until that is done"
					: null,
				p.neoUpdating()
					? "neod is being updated. Wait until that is done"
					: null,
			);
		else if (p.updating(box))
			found.push(`${nameOf(box)} is being updated. Wait until that is done`);
		return found.flatMap((text) => text ?? []);
	};

	const machineWork: PowerDeps["machineWork"] = (box, sees) => {
		const machine = p.machines?.busyWith(box);
		return machine ? machineWorkText(machine, sees) : null;
	};

	const notes: PowerDeps["notes"] = async (action) => {
		const out: PowerNote[] = [];
		for (const text of await p.rebootNotes().catch(() => []))
			out.push({ tone: "warn", text: `${text}.` });
		const hold = p.kernelHold();
		if (hold) {
			const { title, detail } = kernelHoldText(hold);
			out.push(
				hold.why === "incomplete"
					? { tone: "danger", title, text: detail }
					: { tone: "warn", text: detail },
			);
		}
		if (p.assistantAnswers())
			out.push({
				tone: "warn",
				text: "The Assistant is answering. Its answer is cut off.",
			});
		if (p.dataDisks() > 0)
			out.push({
				tone: "info",
				text: `Data disks are connected again at the ${action === "reboot" ? "" : "next "}start; one that is missing holds it up for about ten seconds.`,
			});
		return out;
	};

	const power = new PowerService({
		db: p.db,
		clock: p.clock,
		boxes,
		facts,
		helper,
		jobs: p.jobs,
		gate: p.gate,
		machines: (box) => {
			const { machines } = p;
			return machines ? stopMachinesOf(machines, box) : null;
		},
		containers: async (box) => {
			if (!p.docker && box === "local") return 0;
			const driver =
				box === "local" ? p.host.docker : (p.host.dockers?.on(box) ?? null);
			return driver ? (await driver.containers()).length : null;
		},
		work,
		machineWork,
		lock: () => lockOf(p),
		unlockProblem: p.unlockProblem,
		notes,
		expect: p.expect,
		onError: p.onError,
		...(p.timing && { timing: p.timing }),
	});

	const audited: Parameters<PowerService["recover"]>[0] = (
		action,
		target,
		detail,
		box,
	) => writeAudit(p.db, p.clock(), { action, target, detail, box });
	const services = new OpsServices({
		db: p.db,
		clock: p.clock,
		boxes,
		facts,
		helper,
		hidden: p.hidden,
		wanted: (box, service) =>
			box.id === "local" ? p.wanted(service) : wantedOn(box, service),
		libvirtAnswers: async (box) => {
			const { vm } = p.host;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const silent = new Promise<false>((done) => {
				timer = setTimeout(done, LIBVIRT_MS, false);
				timer.unref?.();
			});
			const said = async () => {
				await (isCompositeVm(vm) ? vm.on(box) : vm).list();
				return true;
			};
			return Promise.race([said().catch(() => false), silent]).finally(() =>
				clearTimeout(timer),
			);
		},
		restartNeod: async () => {
			const release = p.gate.hold();
			try {
				const what = p.gate.running();
				if (what) throw new NeoError("CONFLICT", what);
				await p.host.helper.call("host.neod.restart", {});
			} catch (error) {
				release();
				throw error;
			}
			p.gate.openAfter(HOLD_AFTER_MS);
		},
		restartTunnel: p.restartTunnel,
		held: (box) => {
			if (power.covers(box))
				return `${box === "local" ? "This server" : nameOf(box)} is about to restart or to be switched off.`;
			return box === "local" && p.gate.holding() ? p.gate.reason() : null;
		},
		audit: (action, target, detail, box) =>
			audited(action, target, { ...detail }, box),
		onError: p.onError,
	});
	const journal = new JournalReader({ boxes, helper });
	const audit = new AuditReader({
		db: p.db,
		clock: p.clock,
		owners: () => p.owners(),
		networkOf: p.networkOf,
		hostName: hostname,
	});
	const retention = new AuditPruner({
		db: p.db,
		clock: p.clock,
		onError: p.onError,
	});

	// while a box goes down or comes back, neod stays: it steers that
	p.gate.add(() => {
		const run = power.status(() => false).run;
		return run?.state === "running" && run.box !== "local"
			? `${run.name} is being restarted or switched off. Wait until that is done.`
			: null;
	});

	/** Boxes that were expected to be away and answer again, or are gone from the list. */
	const lookAtExpected = async (): Promise<void> => {
		for (const { box, expected } of p.expect.list()) {
			const now = boxes().find((b) => b.id === box);
			if (!now) p.expect.clear(box);
			else if (now.link === "online") {
				const said = await facts.read(box).catch(() => null);
				if (said) p.expect.seen(box, said.bootId);
			}
			// back on another release: it cannot say more than that it is there
			else if (now.link === "mismatch" && p.clock() - expected.at > 60_000)
				p.expect.clear(box);
		}
	};
	const look = () =>
		void lookAtExpected().catch((error) =>
			p.onError("a box that came back", error),
		);

	const attention = () => [...power.attention(), ...services.attention()];
	let timer: ReturnType<typeof setInterval> | undefined;
	let offBoxes = () => {};
	let notifier: ReturnType<typeof attachServiceNotify> | undefined;
	return {
		power,
		services,
		journal,
		audit,
		retention,
		attention,
		async start() {
			await power.recover(audited);
			retention.start();
			offBoxes = p.boxes?.onChange(look) ?? offBoxes;
			timer = setInterval(look, EXPECT_TICK_MS);
			timer.unref?.();
			notifier = attachServiceNotify({
				items: () => services.attention(),
				notify: p.notify,
				clock: p.clock,
				onError: p.onError,
			});
			// reading the units takes a moment, and the start of neod does not wait for it
			void services
				.start()
				.catch((error) => p.onError("the services could not be read", error));
		},
		stop() {
			offBoxes();
			clearInterval(timer);
			notifier?.detach();
			services.stop();
			retention.stop();
		},
	};
}
