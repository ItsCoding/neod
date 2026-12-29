import { randomUUID } from "node:crypto";
import {
	assertNameFreeOn,
	helperOn,
	type VmDriver,
	type VolumeInfo,
	vmOn,
} from "@neo/host";
import {
	AddDiskInput,
	BoxId,
	ConsoleTicket,
	CreateMachineInput,
	DeleteMachineInput,
	DiskTarget,
	ExpandDiskInput,
	ExportFile,
	ExportFileInput,
	ExportInput,
	type FeatureId,
	HardwareInput,
	HardwareResult,
	HostCapacity,
	HostnameRemoveInput,
	HostnameTestInput,
	HostnameTestResult,
	HostnameUpdateInput,
	isVmDiskPool,
	JobId,
	Machine,
	MachineColorSetInput,
	MachineDetail,
	MachineHostnameAddInput,
	MachineLogLine,
	MachineLogsInput,
	MachinePlaceView,
	MachineRefInput,
	type MachinesEvent,
	MachineUuid,
	MoveBackInput,
	MoveCheckInput,
	MoveCheckResult,
	MoveDiskInput,
	MoveInput,
	MoveSettleInput,
	MoveSettlePlan,
	MoveSettleRunInput,
	NeoError,
	OriginalDeleteInput,
	OriginalView,
	ownerSlotOf,
	PowerInput,
	PublicHostname,
	RenameInput,
	RouteCheck,
	SetCdromInput,
	Snapshot,
	SnapshotCreateInput,
	SnapshotDeleteInput,
	SnapshotRevertInput,
	StorageSettings,
	TerminalAccess,
	TerminalEnrollInput,
	TerminalInstallTmuxInput,
	type VmPoolName,
	VmStatsInput,
	type VmStatsLiveEvent,
	VmStatsPoint,
	WebAddress,
	WebAddressEntry,
	WebAddressRemoveInput,
	WebAddressSetInput,
	WebAddressVerifyInput,
} from "@neo/shared";
import { z } from "zod";
import { guestsWithAccess } from "../app-login/guest-access.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { CloudflareService } from "../cloudflare/service.js";
import type { Context } from "../context.js";
import {
	forgetMachineOrigin,
	imageRecord,
	importRoom,
} from "../images/records.js";
import { assertNoSeed } from "../images/seed-volumes.js";
import { guessKind } from "../iso/library.js";
import { FIRST_USER_FILE } from "../jobs/files.js";
import { handOver } from "../jobs/hand-over.js";
import { copiedBytes } from "../jobs/kinds/machine-create.js";
import { newJobId } from "../jobs/service.js";
import { holdUntilEnded, reportWritten } from "../machines/create-claims.js";
import { planImages } from "../machines/create-image.js";
import { deleteExport, listExports } from "../machines/exports.js";
import {
	assertDriveFree,
	planFirstStart,
} from "../machines/first-start-plan.js";
import { boxNeed, poolNeed, type Release } from "../machines/guard.js";
import {
	boxNameOf,
	dropImageCopies,
	imageRefusal,
	imageUse,
	noteImageCopies,
} from "../machines/image-copies.js";
import { moveChecks } from "../machines/move.js";
import {
	onlyOnCopy,
	planStuckMove,
	settleStuckMove,
	startMove,
	startMoveBack,
	startOriginalDelete,
} from "../machines/move-start.js";
import type { Moves } from "../machines/move-wiring.js";
import { FirmwareKind } from "../machines/originals.js";
import { assertPlaceOnBox, poolsOf } from "../machines/places.js";
import type { MachineService } from "../machines/service.js";
import { startExport } from "../machines/start-export.js";
import {
	readStorageSettings,
	writeStorageSettings,
} from "../machines/storage-settings.js";
import {
	allowOpening,
	authedProcedure,
	consoleShellProcedure,
	criticalProcedure,
	router,
	sessionActive,
} from "../trpc.js";
import { publicNameSteps } from "./public-tell.js";
import { Ok } from "./stub.js";

/** The machine service, or UNAVAILABLE when `machines` is not in the features list. */
export function machinesOf(ctx: Context): MachineService {
	const machines = ctx.services.machines;
	if (!machines) throw new NeoError("UNAVAILABLE", "Machines are not enabled");
	return machines;
}

/** What moving a machine to the other box needs, or UNAVAILABLE when there is no other box to move to. */
function movesOf(ctx: Context): Moves {
	machinesOf(ctx);
	const moves = ctx.services.moves;
	if (!moves)
		throw new NeoError("UNAVAILABLE", "Moving machines is not enabled");
	return moves;
}

/** A feature the owner switched on in `NEO_FEATURES`; the UI hides what is off and the server refuses it too. */
export function featureOn(ctx: Context, feature: FeatureId): void {
	if (!ctx.deps.config.features.includes(feature))
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
}

/** The terminal access service, or UNAVAILABLE when `terminal.vms` (with `terminal` and `machines`) is not on. */
function terminalAccessOf(ctx: Context) {
	featureOn(ctx, "terminal.vms");
	const access = ctx.services.terminalAccess;
	if (!access)
		throw new NeoError("UNAVAILABLE", "Terminal access is not enabled");
	return access;
}

/** The web address service: needs `machines.web-address` and the `gateway`. */
function webAddressOf(ctx: Context) {
	featureOn(ctx, "machines.web-address");
	const web = ctx.services.webAddress;
	if (!web) throw new NeoError("UNAVAILABLE", "Web addresses are not enabled");
	return web;
}

/**
 * Saves a web address. A desktop-only one that guests have and that is to ask for sign-in lets them in, which takes the
 * owner's password step. The store of web addresses has no such step, so it is taken here: the rest of the change is saved
 * first, then the sign-in.
 */
async function setWebAddress(ctx: Context, input: WebAddressSetInput) {
	const web = webAddressOf(ctx);
	const who = { ...auditActor(ctx), ip: ctx.ip };
	const gateway = ctx.services.gateway;
	const route =
		input.auth === "login" && input.slot !== undefined
			? gateway
					?.routesOf("machine", uuidOf(machinesOf(ctx), input.name))
					.find((r) => ownerSlotOf(r.owner) === input.slot)
			: undefined;
	if (
		!gateway ||
		route?.auth !== "neo" ||
		guestsWithAccess(ctx.deps.db, route.owner) === 0
	)
		return web.set(input, who);
	await gateway.assertLoginOffered(route.auth);
	// beside a public name for anyone a machine takes no sign-in: said before anything is asked or saved
	// (as of an open address: what this switch itself opens is asked about below, or refused by the save)
	gateway.confirmSignIn(route, "none");
	// on another port it is another app, and the guests stay with the old one: then nobody new gets in
	const stay = "port" in route.upstream && route.upstream.port === input.port;
	if (stay)
		gateway.confirmSignIn(route, route.auth, allowOpening(ctx, input.widen));
	const { auth: _, ...rest } = input;
	await web.set(rest, who);
	try {
		await gateway.setRouteAuth(route.id, "login", { confirmed: stay });
	} finally {
		// stored but not live is a change all the same
		if (gateway.routes().find((r) => r.id === route.id)?.auth === "login")
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...who,
				action: `gateway.route.sign-in login${stay ? " widened" : ""}`,
				target: input.label,
			});
	}
	const saved = web.get(input.name).find((e) => e.slot === input.slot);
	if (!saved) throw new NeoError("UNAVAILABLE", "The gateway is not set up");
	return saved;
}

/**
 * The Cloudflare service for the public names of machines: needs `machines.web-address` (the name points at the web address)
 * and Cloudflare publishing, which exists where Docker is enabled.
 */
function machinePublishingOf(ctx: Context): CloudflareService {
	featureOn(ctx, "machines.web-address");
	const cloudflare = ctx.services.cloudflare;
	if (!cloudflare)
		throw new NeoError(
			"UNAVAILABLE",
			"Public names need Cloudflare publishing (Docker is not enabled)",
		);
	return cloudflare;
}

/** The public names of one machine, as the Publishing tab lists them. */
const namesOfMachine = (cloudflare: CloudflareService, name: string) =>
	cloudflare.list().filter((h) => h.machine === name);

export const auditMachine = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

const GIB = 2 ** 30;

/** The uuid of a machine in the cache (NOT_FOUND when there is none of that name). */
function uuidOf(machines: MachineService, name: string): string {
	const machine = machines.list().find((m) => m.name === name);
	if (!machine)
		throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
	return machine.id;
}

function metricsOf(ctx: Context) {
	const metrics = ctx.services.vmMetrics;
	if (!metrics) throw new NeoError("UNAVAILABLE", "Machines are not enabled");
	return metrics;
}

/**
 * The room a snapshot may take in each pool: a quarter of what the disks there use, plus the RAM of a running machine, which goes to
 * the pool of its first disk.
 */
function snapshotRoom(
	detail: MachineDetail,
): { pool: VmPoolName; bytes: number }[] {
	const ram = detail.state === "stopped" ? 0 : detail.memoryMiB * 2 ** 20;
	const pools = poolsOf(detail.disks);
	const [only = "neo-vms"] = pools;
	if (pools.length < 2)
		return [
			{ pool: only, bytes: Math.round(detail.diskAllocationBytes / 4) + ram },
		];
	return pools.map((pool, i) => ({
		pool,
		bytes:
			Math.round(
				detail.disks
					.filter((d) => d.pool === pool)
					.reduce((sum, d) => sum + d.allocationBytes, 0) / 4,
			) + (i === 0 ? ram : 0),
	}));
}

/**
 * Asks the guard for the room a snapshot may need (a quarter of what the disks use, plus the RAM of a running
 * machine), then takes it. Runs inside the machine's queued operation.
 */
async function takeSnapshot(
	machines: MachineService,
	input: {
		name: string;
		snapshot: string;
		description: string;
		memory: boolean;
	},
	/** `machines.memory-snapshots`: an external snapshot of a running machine may include its RAM. */
	memoryFeature: boolean,
): Promise<Snapshot> {
	const detail = await machines.driver.get(input.name);
	if (!detail)
		throw new NeoError("NOT_FOUND", `The machine ${input.name} does not exist`);
	const running = detail.state !== "stopped";
	// An internal snapshot of a running machine always has its RAM (the driver ignores the flag). An external one has it
	// only when the owner asked, the feature is on and the machine can save it (no clipboard channel, L9).
	const memory =
		detail.snapshots.strategy === "external"
			? running &&
				input.memory &&
				memoryFeature &&
				detail.snapshots.live.memoryOptional === true
			: input.memory;
	const held: Release[] = [];
	try {
		for (const { pool, bytes } of snapshotRoom(detail))
			held.push(
				await machines.guard.check({
					bytes,
					purpose: "snapshot",
					...boxNeed(detail.box),
					...poolNeed(pool),
				}),
			);
		return await machines.driver.createSnapshot(input.name, {
			snapshot: input.snapshot,
			description: input.description,
			memory,
		});
	} finally {
		for (const release of held) release();
	}
}

/**
 * Checks everything that can be checked before work starts, claims the name (and holds a clone's source) until the
 * job ends, and starts the `machine.create` job.
 */
async function startCreate(
	ctx: Context,
	machines: MachineService,
	input: CreateMachineInput,
): Promise<{ jobId: string }> {
	const { name } = input;
	if (
		(input.source.kind === "iso" || input.source.kind === "import") &&
		input.source.image.pool === "neo-iso"
	)
		assertNoSeed(input.source.image.volume);
	// The box the machine is made on: a clone is made where its source is, because the copy never leaves the box.
	const cloneName =
		input.source.kind === "clone" ? input.source.from : undefined;
	const cloneFrom = cloneName
		? machines.list().find((m) => m.name === cloneName)
		: undefined;
	const box = input.box ?? cloneFrom?.box ?? "local";
	if (cloneFrom && cloneFrom.box !== box)
		throw new NeoError(
			"INVALID",
			`A clone is made on the box of ${cloneFrom.name}; choose that box or copy it by backup`,
		);
	// A box that is not known (or is away) fails here, before anything is claimed.
	const driver = vmOn(machines.driver, box);
	// Check and claim in one step, before anything is awaited: two creates of one name (a double click, two tool calls, one for each
	// box) cannot both pass. The claim is held until the job has ended; the checks that wait (the boxes themselves) come after it.
	if (machines.list().some((m) => m.name === name) || machines.isReserved(name))
		throw new NeoError("CONFLICT", `A machine named ${name} already exists`);
	const unreserve = machines.reserveName(name);
	let started: Awaited<ReturnType<typeof startCreateClaimed>>;
	try {
		// Box 2 is asked too, and a box that cannot be asked is judged by its last list; an unknown one refuses.
		await assertNameFreeOn(machines.driver, name, box);
		started = await startCreateClaimed(ctx, machines, input, {
			box,
			driver,
			unreserve,
		});
	} catch (error) {
		unreserve();
		throw error;
	}
	// From here on the claims are the job's. What cannot be handed over cancels it, and its undo gives them back.
	const { jobId, firstUser } = started;
	if (firstUser)
		await handOver(ctx.services.jobs, jobId, FIRST_USER_FILE, () => firstUser);
	return { jobId };
}

/** The rest of `startCreate`, once the name is claimed; the claim is the job's from the moment it has started. */
async function startCreateClaimed(
	ctx: Context,
	machines: MachineService,
	input: CreateMachineInput,
	claimed: { box: BoxId; driver: VmDriver; unreserve: () => void },
): Promise<{ jobId: string; firstUser?: string | undefined }> {
	const { name } = input;
	const { box, driver, unreserve } = claimed;
	assertPlaceOnBox(input.place, box);
	const pool = await machines.places.ready(input.place ?? "system");
	if (
		(await driver.volumes(pool)).some((v) => v.name === `${name}-disk0.qcow2`)
	)
		throw new NeoError(
			"CONFLICT",
			`A disk named ${name}-disk0.qcow2 already exists; choose another name`,
		);
	const caps = await driver.capabilities();
	if (!caps.presets.includes(input.preset))
		throw new NeoError(
			"INVALID",
			input.preset === "windows11"
				? "Windows 11 needs an x86_64 host"
				: "This preset is not available on this host",
		);
	if (input.diskBus === "nvme")
		throw new NeoError(
			"INVALID",
			"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
		);
	if (
		input.network.kind === "bridge" &&
		!caps.bridges.includes(input.network.bridge)
	)
		throw new NeoError(
			"INVALID",
			"The LAN bridge is not set up on this host; choose the NAT network",
		);
	if (input.network.kind === "nat" && !caps.natAvailable)
		throw new NeoError(
			"INVALID",
			"The NAT network is not available on this host",
		);

	// Where the image lies, and what has to be copied to this box before the machine can be made.
	const boxName = (id: BoxId) => boxNameOf(ctx.services.boxes, id);
	const plan = await planImages(
		{
			machines,
			db: ctx.deps.db,
			jobs: ctx.services.jobs,
			now: ctx.deps.clock,
			boxName,
			boxes: ctx.services.boxes?.list().map((b) => b.id) ?? [],
			assertNasImage: async (pool) =>
				await ctx.services.nas?.assertImageAvailable(pool),
		},
		input,
		box,
	);

	if (input.source.kind === "clone")
		await machines.assertSettled(input.source.from, "a copy of it");
	const { firstStarts } = ctx.services;
	if (!firstStarts && input.firstStart)
		throw new NeoError("UNAVAILABLE", "First starts are not set up here");
	const firstStart = firstStarts
		? await planFirstStart(
				{ db: ctx.deps.db, starts: firstStarts, machines: machines.list() },
				input,
				box,
				plan.image,
			)
		: null;

	// How much room the machine needs: its disk, or the disks it is copied from.
	let bytes = input.diskGiB * GIB;
	let release: (() => void) | null = null;
	// an import is unpacked on the system disk, also when the machine's disk goes to another
	let stagingBytes = 0;
	let convertBytes: number | undefined;
	try {
		if (input.source.kind === "iso" || input.source.kind === "import") {
			const { image } = input.source;
			const found = plan.image as VolumeInfo;
			if (input.source.kind === "import") {
				if (guessKind(image.volume) !== "disk-image")
					throw new NeoError("INVALID", "That file is not a disk image");
				// The staging area holds the copy of the image, the decompressed image (an .xz grows a lot) and the converted file, and
				// then the volume in the pool is made: several times the size of the image.
				const room = importRoom(
					found,
					image.pool === "neo-iso"
						? imageRecord(ctx.deps.db, input.source.from ?? box, found)
						: null,
				);
				convertBytes = Math.ceil(room.converted);
				if (pool === "neo-vms") bytes = Math.max(bytes, room.all);
				else stagingBytes = room.staging;
			}
		} else if (input.source.kind === "clone") {
			const from = input.source.from;
			const source = machines.list().find((m) => m.name === from);
			if (!source)
				throw new NeoError("NOT_FOUND", `The machine ${from} does not exist`);
			if (source.state !== "stopped")
				throw new NeoError(
					"CONFLICT",
					`Shut down ${source.name} before cloning`,
				);
			bytes = Math.max(bytes, source.diskCapacityBytes);
			await machines.places.readyFor((await driver.get(from))?.disks ?? []);
			// The source cannot be started or changed while it is being copied.
			release = await machines.hold(
				source.name,
				"export",
				source.box ?? "local",
			);
		}
		// The room stays promised to this job until it ends, so a second request cannot spend it again.
		const undisk = await machines.guard.check({
			bytes,
			purpose: "create",
			...boxNeed(box),
			...poolNeed(pool),
		});
		// an image that is copied into the box's library takes room there, in another pool than the disk
		const imageBytes = plan.copies.reduce(
			(sum, c) => sum + (c.there ? 0 : c.bytes),
			0,
		);
		let unimage: Release = () => {};
		let unstage: Release = () => {};
		if (stagingBytes > 0)
			try {
				unstage = await machines.guard.check({
					bytes: stagingBytes,
					purpose: "create",
				});
			} catch (error) {
				undisk();
				throw error;
			}
		if (imageBytes > 0)
			try {
				unimage = await machines.guard.check({
					bytes: imageBytes,
					purpose: "image",
					...boxNeed(box),
				});
			} catch (error) {
				undisk();
				unstage();
				throw error;
			}
		const unspace = () => {
			undisk();
			unstage();
			unimage();
		};
		// a job's parameters are kept: what the machine is given at its first start is not among them
		const { opId: _, firstStart: __, ownIdentity: ___, ...rest } = input;
		const uuid = randomUUID();
		// What the job writes and reads is written down before it starts: a server that stops right after the start knows it.
		const id = newJobId();
		try {
			noteImageCopies(ctx.deps.db, plan.records(id), ctx.deps.clock());
			if (firstStart)
				firstStarts?.expect({ machineUuid: uuid, box, ...firstStart.row });
			const job = await ctx.services.jobs.start(
				"machine.create",
				{
					...rest,
					source: plan.source,
					...boxNeed(box),
					uuid,
					...firstStart?.params,
					reserveBytes: Math.ceil(bytes),
					...(convertBytes !== undefined ? { convertBytes } : {}),
					...(plan.copies.length > 0
						? {
								copies: plan.copies.map((c) =>
									c.from === "local" ? c : { ...c, fromName: boxName(c.from) },
								),
								boxName: boxName(box),
							}
						: {}),
					...(plan.drivers === false ? { drivers: false } : {}),
				},
				id,
			);
			// What the job has written stops counting as room still to be spent. While it copies images, its percentage counts
			// their bytes only, and the steps after that tell none.
			if (plan.copies.length === 0)
				reportWritten(
					ctx.services.jobs,
					job.id,
					undisk,
					(percent) => (bytes * percent) / 100,
				);
			else
				reportWritten(ctx.services.jobs, job.id, unimage, (percent) =>
					copiedBytes(plan.copies, percent),
				);
			const held = release;
			// Released when the job has really ended: a cancel flips the row at once, the job still undoes its work.
			holdUntilEnded(ctx.services.jobs, job.id, () => {
				unreserve();
				unspace();
				held?.();
			});
			release = null;
			return { jobId: job.id, firstUser: firstStart?.handOver };
		} catch (error) {
			dropImageCopies(ctx.deps.db, id, ctx.deps.clock());
			firstStarts?.unexpect(uuid);
			unreserve();
			unspace();
			throw error;
		}
	} finally {
		release?.();
		plan.release();
	}
}

/** A burst of changes with more than this many waiting is replaced by one fresh snapshot. */
const MAX_BACKLOG = 200;

// The 2a.7 contract: inputs and outputs are final, the bodies are filled by 2a.16 and the tasks after it.
export const machinesRouter = router({
	list: authedProcedure
		.output(z.array(Machine))
		.query(({ ctx }) => machinesOf(ctx).list()),

	/**
	 * Starts with a full snapshot (also after a reconnect), then upserts and removals. The session is re-checked before
	 * each yield, so a revoked or expired one ends the stream.
	 */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const machines = machinesOf(ctx);
		let backlog: MachinesEvent[] = [];
		let wake = () => {};
		// Listening starts before the snapshot is read, so nothing between the two is lost (a repeat is harmless).
		const onChange = (event: MachinesEvent) => {
			backlog.push(event);
			if (backlog.length > MAX_BACKLOG)
				backlog = [{ kind: "snapshot", machines: machines.list() }];
			wake();
		};
		machines.events.on("change", onChange);
		signal?.addEventListener("abort", () => wake());
		const active = () => {
			if (!ctx.session || !sessionActive(ctx, ctx.session)) {
				throw new NeoError("UNAUTHENTICATED", "Sign in first");
			}
		};
		try {
			active();
			yield { kind: "snapshot", machines: machines.list() } as const;
			while (!signal?.aborted) {
				const next = backlog.shift();
				if (!next) {
					await new Promise<void>((resolve) => {
						wake = resolve;
						if (backlog.length > 0 || signal?.aborted) resolve();
					});
					continue;
				}
				active();
				yield next;
			}
		} finally {
			machines.events.off("change", onChange);
		}
	}),

	get: authedProcedure
		.input(MachineRefInput)
		.output(MachineDetail)
		.query(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			const detail = await machines.get(input.name);
			// a page that cannot tell that there is a second box still warns before the only copy is deleted
			const firstStart = ctx.services.firstStarts?.view(detail);
			return {
				...detail,
				...(machines.originals.get(detail.id) ? { keptOriginal: true } : {}),
				...(firstStart ? { firstStart } : {}),
			};
		}),

	capacity: authedProcedure
		.output(HostCapacity)
		.input(z.object({ box: BoxId.optional() }).optional())
		.query(({ ctx, input }) => machinesOf(ctx).capacity(input?.box)),

	/** Disk > VM reserve: how much of the VM pool stays free. */
	storage: router({
		get: authedProcedure.output(StorageSettings).query(({ ctx }) => {
			machinesOf(ctx);
			return readStorageSettings(ctx.deps.db);
		}),
		set: authedProcedure
			.input(StorageSettings)
			.output(StorageSettings)
			.mutation(({ ctx, input }) => {
				machinesOf(ctx);
				const next = writeStorageSettings(ctx.deps.db, input, ctx.deps.clock());
				auditMachine(ctx, "machines.storage.set", `${next.reservePercent} %`);
				return next;
			}),
	}),

	/** What is looked at before a machine moves to the other box, and what each check found. Nothing is changed. */
	moveCheck: authedProcedure
		.input(MoveCheckInput)
		.output(MoveCheckResult)
		.query(({ ctx, input }) =>
			moveChecks(movesOf(ctx).deps, {
				name: input.name,
				to: input.to,
				backup: input.backup,
			}),
		),

	/** Moves a machine to the other box: a job. The same move asked twice (a retry, a double click) answers with the job that runs. */
	move: authedProcedure
		.input(MoveInput)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx, input }) => {
			const moves = movesOf(ctx);
			const running = ctx.services.jobs
				.list({ active: true })
				.find((j) => j.kind === "machine.move" && j.target === input.name);
			if (running) return { jobId: running.id };
			await machinesOf(ctx).assertSettled(input.name, "a move");
			const started = await startMove(moves.deps, {
				name: input.name,
				to: input.to,
				backup: input.backup,
			});
			auditMachine(
				ctx,
				`machine.move to=${input.to} backup=${input.backup}`,
				input.name,
			);
			return { jobId: started.jobId as never };
		}),

	/** Goes back: the machine on this box is deleted with its disks (what was written since the move is lost) and the kept original runs again. */
	moveBack: criticalProcedure
		.input(MoveBackInput)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx, input }) => {
			const moves = movesOf(ctx);
			const running = ctx.services.jobs
				.list({ active: true })
				.find((j) => j.kind === "machine.moveback" && j.target === input.name);
			if (running) return { jobId: running.id };
			const started = await startMoveBack(moves.deps, { name: input.name });
			auditMachine(ctx, "machine.moveback", input.name);
			return { jobId: started.jobId as never };
		}),

	/**
	 * Deletes the original a move kept: its disks go. It cannot be undone, and it is refused while the copy on the other box is not seen
	 * to be there (then the original is the last copy). Its UEFI variables and TPM state do NOT go: no operation of the helper removes them
	 * (that would be a new root path, the owner's decision), so they stay in libvirt's folders on that box, and a new machine of the same
	 * name there would find the old NVRAM file. The screen must not promise more.
	 */
	originalDelete: criticalProcedure
		.input(OriginalDeleteInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const moves = movesOf(ctx);
			const name =
				moves.deps.machines.originals.get(input.uuid)?.name ?? input.uuid;
			await startOriginalDelete(moves.deps, { uuid: input.uuid });
			auditMachine(ctx, "machine.original.delete", name);
			return { ok: true as const };
		}),

	/**
	 * What neod sees of a move that cannot finish by itself (the item "Settle this move" on Home) and what settling would do about it,
	 * in plain words. Reads only; `lost` is a box that is offline and gone for good.
	 */
	moveSettlePlan: authedProcedure
		.input(MoveSettleInput)
		.output(MoveSettlePlan)
		.query(({ ctx, input }) => planStuckMove(movesOf(ctx).deps, input)),

	/** Settles a stuck move by that plan. It deletes nothing; critical because it ends the reservation of the original's name and disks. */
	moveSettle: criticalProcedure
		.input(MoveSettleRunInput)
		.output(z.object({ message: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const moves = movesOf(ctx);
			const name =
				moves.deps.machines.originals.get(input.uuid)?.name ?? input.uuid;
			// The attempt is audited before anything is done, with the choice; the outcome (what was done, or why not) gets its own line.
			const action = `machine.move.settle choice=${input.choice}${input.lost ? ` lost=${input.lost}` : ""}`;
			const actor = auditActor(ctx);
			const line = (suffix: string, extra: Record<string, unknown>) =>
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...actor,
					action: `${action}${suffix}`,
					target: name,
					ip: ctx.ip,
					detail: { ...actor.detail, uuid: input.uuid, ...extra },
				});
			line("", {});
			try {
				const done = await settleStuckMove(moves.deps, {
					uuid: input.uuid,
					lost: input.lost,
					choice: input.choice,
					seen: input.seen,
				});
				line(" done", { will: done.message.slice(0, 600) });
				return { message: done.message };
			} catch (error) {
				line(" failed", {
					code: error instanceof NeoError ? error.code : "INTERNAL",
					why: (error instanceof Error ? error.message : "?").slice(0, 300),
				});
				throw error;
			}
		}),

	/** The originals that moves keep on the box a machine came from, with where each machine lives now. */
	originals: authedProcedure
		.output(z.array(OriginalView))
		.query(({ ctx }) => movesOf(ctx).deps.machines.originals.views()),

	/**
	 * Which of the UEFI variables and TPM state only the copy of a moved machine holds: said before the owner deletes the copy, or goes
	 * back (`back`: also why going back would be refused now).
	 */
	originalOnlyOnCopy: authedProcedure
		.input(z.object({ uuid: MachineUuid, back: z.boolean().optional() }))
		.output(
			z.object({
				kinds: z.array(FirmwareKind),
				// of `kinds`: neod cannot tell whether the original has them
				unsure: z.array(FirmwareKind),
				noWayBack: z.string().nullable(),
				// with `back`: what going back deletes on the box of the copy, and whether it was written since the move
				disks: z.array(z.string()),
				written: z.boolean(),
			}),
		)
		.query(({ ctx, input }) => onlyOnCopy(movesOf(ctx).deps, input)),

	power: authedProcedure
		.input(PowerInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			await machines.power(input.name, input.action, input.opId);
			auditMachine(ctx, `machine.power ${input.action}`, input.name);
			return { ok: true as const };
		}),

	create: authedProcedure
		.input(CreateMachineInput)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			// The same opId (a double click, a retry) starts one job and answers with it again.
			const started = await machines.run(input.name, "create", input.opId, () =>
				startCreate(ctx, machines, input),
			);
			auditMachine(
				ctx,
				`machine.create ${input.source.kind} ${input.preset}`,
				input.name,
			);
			return { jobId: started.jobId };
		}),

	rename: authedProcedure
		.input(RenameInput)
		.output(Machine)
		.mutation(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			// A rename has no opId: a retry sets the same title again, which changes nothing.
			await machines.run(input.name, "rename", randomUUID(), () =>
				machines.driver.setTitle(input.name, input.title),
			);
			auditMachine(ctx, "machine.rename", input.name);
			const machine = machines.list().find((m) => m.name === input.name);
			if (!machine)
				throw new NeoError(
					"NOT_FOUND",
					`The machine ${input.name} does not exist`,
				);
			return machine;
		}),

	firstStart: router({
		/** The owner ends the first start: the commands were run or are not wanted, or the machine does not get past it. */
		done: authedProcedure
			.input(MachineRefInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const machine = await machinesOf(ctx).get(input.name);
				await ctx.services.firstStarts?.done(machine);
				auditMachine(ctx, "machine.first-start.done", input.name);
				return { ok: true as const };
			}),
	}),

	/** The colour of a machine, by its UUID, so a rename or a move keeps it. */
	colour: router({
		set: authedProcedure
			.input(MachineColorSetInput)
			.output(Machine)
			.mutation(({ ctx, input }) => {
				const machine = machinesOf(ctx).setColor(input.id, input.color);
				const who = auditActor(ctx);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					actor: who.actor,
					action: "machine.colour.set",
					target: machine.name,
					ip: ctx.ip,
					detail: { ...who.detail, id: input.id, color: input.color },
				});
				return machine;
			}),
	}),

	delete: authedProcedure
		.input(DeleteMachineInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			const gone = machines.list().find((m) => m.name === input.name);
			await machines.run(input.name, "delete", input.opId, async () => {
				// a file on a data disk that is not there cannot be deleted: said with the disk's name, before anything is gone
				if (input.deleteDisks)
					await machines.places.readyFor(
						(await machines.driver.get(input.name))?.disks ?? [],
					);
				// a machine that was moved here: its move cannot count on it any more, also when the answer to this is lost
				if (gone && machines.originals.get(gone.id)?.state === "kept")
					machines.originals.setFacts(gone.id, { copyGone: true });
				return await machines.driver.deleteMachine(input.name, {
					deleteDisks: input.deleteDisks,
				});
			});
			auditMachine(
				ctx,
				`machine.delete deleteDisks=${input.deleteDisks}`,
				input.name,
			);
			// Its terminal enrolment, host keys and sessions go with it (a new machine of this name starts clean).
			// The machine is gone at this point: a failure here (a busy database, say) must not turn the delete into an
			// error. The row stays hidden until the name is used again, and the line goes to the log hook.
			if (gone) {
				try {
					ctx.services.terminalAccess?.machineDeleted(gone, {
						...auditActor(ctx),
						ip: ctx.ip,
					});
				} catch (error) {
					machines.record(
						input.name,
						"warn",
						"neo",
						`The terminal access of ${input.name} could not be cleaned up (${error instanceof Error ? error.name : "error"})`,
					);
				}
			}
			// Its web address (the gateway route) goes with it; the same rule: a failure here does not undo the delete.
			if (gone) {
				try {
					await ctx.services.webAddress?.forget(gone, {
						...auditActor(ctx),
						ip: ctx.ip,
					});
				} catch (error) {
					machines.record(
						input.name,
						"warn",
						"neo",
						`The web address of ${input.name} could not be removed (${error instanceof Error ? error.name : "error"})`,
					);
				}
			}
			// The CDs of its first start go with it, and what was known about where it came from.
			if (gone) {
				await ctx.services.firstStarts?.gone(gone);
				forgetMachineOrigin(ctx.deps.db, gone.id);
			}
			// Its charts go with it (a machine made again with this UUID must not inherit them).
			if (gone) ctx.services.vmMetrics?.forget(gone.id);
			// Its access to Memory goes with it.
			try {
				if (gone) ctx.services.memory?.machines.forget(input.name);
			} catch (error) {
				machines.record(
					input.name,
					"warn",
					"neo",
					`The Memory access of ${input.name} could not be removed (${error instanceof Error ? error.name : "error"})`,
				);
			}
			// So does its colour.
			try {
				if (gone) machines.forgetColor(gone.id);
			} catch (error) {
				machines.record(
					input.name,
					"warn",
					"neo",
					`The colour of ${input.name} could not be removed (${error instanceof Error ? error.name : "error"})`,
				);
			}
			// What Maintenance knows about its updates goes with it.
			try {
				if (gone) ctx.services.maintenance?.machineDeleted(gone.id);
			} catch (error) {
				machines.record(
					input.name,
					"warn",
					"neo",
					`The update data of ${input.name} could not be removed (${error instanceof Error ? error.name : "error"})`,
				);
			}
			// The Assistant's "allow for this chat" is by name: a machine made later with this name must not inherit it.
			try {
				ctx.services.assistant?.machineDeleted(input.name);
			} catch (error) {
				machines.record(
					input.name,
					"warn",
					"neo",
					`The Assistant's grants for ${input.name} could not be dropped (${error instanceof Error ? error.name : "error"})`,
				);
			}
			return { ok: true as const };
		}),

	hardware: router({
		update: authedProcedure
			.input(HardwareInput)
			.output(HardwareResult)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				const result = await machines.updateHardware(
					input.name,
					input.patch,
					input.opId,
				);
				const keys = Object.entries(input.patch)
					.filter(([, value]) => value !== undefined)
					.map(([key]) => key)
					.sort();
				auditMachine(ctx, `machine.hardware ${keys.join(",")}`, input.name);
				return result;
			}),
	}),

	/** The places a machine's disk can lie in on this server, with their room. */
	places: authedProcedure
		.output(z.array(MachinePlaceView))
		.query(({ ctx }) => machinesOf(ctx).places.list()),

	disks: router({
		expand: authedProcedure
			.input(ExpandDiskInput)
			.output(z.object({ capacityBytes: z.number().int().nonnegative() }))
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				const newBytes = input.newSizeGiB * GIB;
				await machines.run(input.name, "disk", input.opId, async () => {
					// The growth is what the pool must have room for; the driver refuses a size that is not larger.
					const current = (await machines.driver.get(input.name))?.disks.find(
						(d) => d.target === input.target,
					);
					const unspace =
						current && newBytes > current.capacityBytes
							? await machines.guard.check({
									bytes: newBytes - current.capacityBytes,
									purpose: "disk",
									...boxNeed(machines.boxOf(input.name)),
									...poolNeed(
										isVmDiskPool(current.pool) ? current.pool : "neo-vms",
									),
								})
							: undefined;
					try {
						await machines.driver.expandDisk(
							input.name,
							input.target,
							newBytes,
						);
					} finally {
						unspace?.();
					}
				});
				auditMachine(
					ctx,
					`machine.disk.expand ${input.target} ${input.newSizeGiB}GiB`,
					input.name,
				);
				const disk = (await machines.get(input.name)).disks.find(
					(d) => d.target === input.target,
				);
				return { capacityBytes: disk?.capacityBytes ?? newBytes };
			}),
		add: authedProcedure
			.input(AddDiskInput)
			.output(z.object({ target: DiskTarget }))
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				if (input.bus === "nvme")
					throw new NeoError(
						"INVALID",
						"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
					);
				const sizeBytes = input.sizeGiB * GIB;
				const box = machines.boxOf(input.name);
				assertPlaceOnBox(input.place, box);
				const target = await machines.run(
					input.name,
					"disk",
					input.opId,
					async () => {
						const pool = await machines.places.ready(input.place ?? "system");
						const unspace = await machines.guard.check({
							bytes: sizeBytes,
							purpose: "disk",
							...boxNeed(box),
							...poolNeed(pool),
						});
						try {
							return await machines.driver.addDisk(
								input.name,
								sizeBytes,
								input.bus,
								...(pool === "neo-vms" ? [] : [{ pool }]),
							);
						} finally {
							unspace();
						}
					},
				);
				auditMachine(
					ctx,
					`machine.disk.add ${target} ${input.sizeGiB}GiB ${input.bus}${input.place && input.place !== "system" ? ` on ${input.place}` : ""}`,
					input.name,
				);
				return { target };
			}),
		/** Moves one disk to another place of this server, or brings in one that lies outside neod's folders. */
		move: authedProcedure
			.input(MoveDiskInput)
			.output(z.object({ jobId: JobId }))
			.mutation(async ({ ctx, input }) => {
				machinesOf(ctx);
				const moves = ctx.services.diskMoves;
				if (!moves)
					throw new NeoError("UNAVAILABLE", "Moving disks is not enabled");
				const { jobId, from } = await moves.move(input);
				// a folder neod does not manage is not named: the path is the owner's
				auditMachine(
					ctx,
					`machine.disk.move ${input.target} from ${from ?? "outside"} to ${input.to}`,
					input.name,
				);
				return { jobId };
			}),
	}),

	cdrom: router({
		set: authedProcedure
			.input(SetCdromInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				if (input.image) {
					if (input.image.pool === "neo-iso") assertNoSeed(input.image.volume);
					await ctx.services.nas?.assertImageAvailable(input.image.pool);
				}
				if (ctx.services.firstStarts)
					await assertDriveFree(
						machines,
						ctx.services.firstStarts,
						input.name,
						input.target ?? null,
					);
				// a file that is not whole on the machine's box is not put into a drive
				if (input.image?.pool === "neo-iso") {
					const box =
						machines.list().find((m) => m.name === input.name)?.box ?? "local";
					const use = imageUse(ctx.deps.db, ctx.services.jobs, {
						box,
						name: input.image.volume,
					});
					if (use && use !== "reading")
						throw imageRefusal(
							use,
							input.image.volume,
							boxNameOf(ctx.services.boxes, box),
						);
				}
				await machines.run(input.name, "cdrom", input.opId, () =>
					machines.driver.setCdrom(
						input.name,
						input.target ?? null,
						input.image,
					),
				);
				auditMachine(
					ctx,
					input.image
						? `machine.cdrom insert ${input.image.volume}`
						: "machine.cdrom eject",
					input.name,
				);
				return { ok: true as const };
			}),
	}),

	snapshots: router({
		list: authedProcedure
			.input(MachineRefInput)
			.output(z.array(Snapshot))
			.query(({ ctx, input }) => machinesOf(ctx).snapshots(input.name)),
		create: authedProcedure
			.input(SnapshotCreateInput)
			.output(Snapshot)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				await machines.assertSettled(input.name, "a snapshot");
				const snapshot = await machines.run(
					input.name,
					"snapshot",
					input.opId,
					() =>
						takeSnapshot(
							machines,
							input,
							ctx.deps.config.features.includes("machines.memory-snapshots"),
						),
				);
				auditMachine(
					ctx,
					`machine.snapshot.create ${input.snapshot}`,
					input.name,
				);
				return snapshot;
			}),
		revert: authedProcedure
			.input(SnapshotRevertInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				if (input.safetySnapshot)
					await machines.assertSettled(input.name, "a snapshot");
				await machines.run(input.name, "revert", input.opId, async () => {
					// a snapshot may bring a running machine back: like a start, not for the copy of an open move
					const current = await machines.driver.get(input.name);
					if (current) await machines.assertMoveOver(current, "revert");
					const known = await machines.driver.snapshots(input.name);
					if (!known.some((s) => s.name === input.snapshot))
						throw new NeoError(
							"NOT_FOUND",
							`${input.name} has no snapshot ${input.snapshot}`,
						);
					// The safety copy comes first, in the same queued operation: when it fails nothing is reverted.
					if (input.safetySnapshot)
						await takeSnapshot(
							machines,
							{
								name: input.name,
								snapshot: input.safetySnapshot,
								description: `Safety copy before rolling back to ${input.snapshot}`,
								memory: true,
							},
							ctx.deps.config.features.includes("machines.memory-snapshots"),
						);
					await machines.driver.revertSnapshot(input.name, input.snapshot);
				});
				auditMachine(
					ctx,
					`machine.snapshot.revert ${input.snapshot}`,
					input.name,
				);
				return { ok: true as const };
			}),
		delete: authedProcedure
			.input(SnapshotDeleteInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				await machines.run(input.name, "snapshot", input.opId, () =>
					machines.driver.deleteSnapshot(input.name, input.snapshot),
				);
				auditMachine(
					ctx,
					`machine.snapshot.delete ${input.snapshot}`,
					input.name,
				);
				return { ok: true as const };
			}),
	}),

	/** Terminal access to a machine (2b.6): one-time enrolment of neo's key with the VM user's password. */
	terminal: router({
		status: authedProcedure
			.input(MachineRefInput)
			.output(TerminalAccess)
			.query(({ ctx, input }) => terminalAccessOf(ctx).status(input.name)),
		/** The password goes through here once (a signed-in session and CSRF); it is typed into ssh and never stored. */
		enroll: authedProcedure
			.input(TerminalEnrollInput)
			.output(TerminalAccess)
			.mutation(({ ctx, input }) =>
				terminalAccessOf(ctx).enroll(input, {
					...auditActor(ctx),
					ip: ctx.ip,
				}),
			),
		/** The sudo password goes through here once, like the enrolment's (a signed-in session and CSRF); it is not kept. */
		installTmux: authedProcedure
			.input(TerminalInstallTmuxInput)
			.output(TerminalAccess)
			.mutation(({ ctx, input }) =>
				terminalAccessOf(ctx).installTmux(input, {
					...auditActor(ctx),
					ip: ctx.ip,
				}),
			),
		remove: authedProcedure
			.input(MachineRefInput)
			.output(TerminalAccess)
			.mutation(({ ctx, input }) =>
				terminalAccessOf(ctx).remove(input.name, {
					...auditActor(ctx),
					ip: ctx.ip,
				}),
			),
	}),

	/** The name under the zone that opens a web page of a machine (2b.5). */
	webAddress: router({
		list: authedProcedure
			.output(z.array(WebAddressEntry))
			.query(({ ctx }) => webAddressOf(ctx).list()),
		get: authedProcedure
			.input(MachineRefInput)
			.output(z.array(WebAddress))
			.query(({ ctx, input }) => webAddressOf(ctx).get(input.name)),
		set: authedProcedure
			.input(WebAddressSetInput)
			.output(WebAddress)
			.mutation(({ ctx, input }) => setWebAddress(ctx, input)),
		remove: authedProcedure
			.input(WebAddressRemoveInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await webAddressOf(ctx).remove(
					input,
					{ ...auditActor(ctx), ip: ctx.ip },
					allowOpening(ctx, input.widen),
				);
				return { ok: true as const };
			}),
		verify: authedProcedure
			.input(WebAddressVerifyInput)
			.output(RouteCheck)
			.mutation(({ ctx, input }) =>
				webAddressOf(ctx).verify(input.name, input.slot),
			),
	}),

	/**
	 * Public Cloudflare names of a machine (VM publishing): each one has its own target on the machine (the address is pinned
	 * when the name is saved; `update` with a `target` pins the current address again). The rules of
	 * `stacks.publishing.hostnames` apply (a signed-in session to add, change or take over; any session to remove or test), and an
	 * id that is not a machine's name is NOT_FOUND here, so a stack's name cannot be changed through a machine.
	 */
	hostnames: router({
		list: authedProcedure
			.input(MachineRefInput)
			.output(z.array(PublicHostname))
			.query(({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				uuidOf(machinesOf(ctx), input.name);
				return namesOfMachine(cloudflare, input.name);
			}),
		add: authedProcedure
			.input(MachineHostnameAddInput)
			.output(z.array(PublicHostname))
			.mutation(async ({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				const view = await cloudflare.addMachineHostname(
					input.machine,
					{
						label: input.label,
						zone: input.zone,
						access: input.access,
						target: input.target,
						...(input.acknowledgeInfrastructure
							? { acknowledgeInfrastructure: true }
							: {}),
					},
					{ allow: allowOpening(ctx, input.widen) },
				);
				auditMachine(ctx, "machine.publishing.hostname-add", view.hostname);
				return namesOfMachine(cloudflare, input.machine);
			}),
		update: authedProcedure
			.input(HostnameUpdateInput)
			.output(z.array(PublicHostname))
			.mutation(async ({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				// before anything is changed: only a machine's own name is edited here
				const machine = cloudflare.machineNameOfHostname(input.id);
				const allow = publicNameSteps(ctx, input);
				const view = await cloudflare.updateHostname(input, { allow });
				auditMachine(ctx, "machine.publishing.hostname-update", view.hostname);
				return namesOfMachine(cloudflare, machine);
			}),
		remove: authedProcedure
			.input(HostnameRemoveInput)
			.output(z.array(PublicHostname))
			.mutation(async ({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				const machine = cloudflare.machineNameOfHostname(input.id);
				const hostname =
					cloudflare.list().find((h) => h.id === input.id)?.hostname ??
					input.id;
				await cloudflare.removeHostname(input.id, {
					allow: allowOpening(ctx, input.widen),
				});
				auditMachine(ctx, "machine.publishing.hostname-remove", hostname);
				return namesOfMachine(cloudflare, machine);
			}),
		takeOver: authedProcedure
			.input(HostnameRemoveInput)
			.output(z.array(PublicHostname))
			.mutation(async ({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				const machine = cloudflare.machineNameOfHostname(input.id);
				const view = await cloudflare.takeOver(input.id);
				auditMachine(
					ctx,
					"machine.publishing.hostname-takeover",
					view.hostname,
				);
				return namesOfMachine(cloudflare, machine);
			}),
		test: authedProcedure
			.input(HostnameTestInput)
			.output(HostnameTestResult)
			.mutation(({ ctx, input }) => {
				const cloudflare = machinePublishingOf(ctx);
				cloudflare.machineNameOfHostname(input.id);
				return cloudflare.test(input.id);
			}),
	}),

	stats: authedProcedure
		.input(VmStatsInput)
		.output(z.array(VmStatsPoint))
		.query(({ ctx, input }) => {
			const machines = machinesOf(ctx);
			return metricsOf(ctx).history(uuidOf(machines, input.name), input.range);
		}),

	/** A snapshot of the last hour, then one point per sample (5 s while somebody listens). */
	statsLive: authedProcedure
		.input(MachineRefInput)
		.subscription(async function* ({ ctx, input, signal }) {
			const machines = machinesOf(ctx);
			const metrics = metricsOf(ctx);
			const uuid = uuidOf(machines, input.name);
			let backlog: VmStatsPoint[] = [];
			let overflowed = false;
			let wake = () => {};
			// Listening starts before the history is read, so no point falls between the two.
			const unsubscribe = metrics.subscribe(uuid, (point) => {
				backlog.push(point);
				if (backlog.length > MAX_BACKLOG) {
					backlog = [];
					overflowed = true;
				}
				wake();
			});
			signal?.addEventListener("abort", () => wake());
			const active = () => {
				if (!ctx.session || !sessionActive(ctx, ctx.session)) {
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				}
			};
			try {
				active();
				yield {
					kind: "snapshot",
					points: metrics.history(uuid, "1h"),
				} satisfies VmStatsLiveEvent;
				while (!signal?.aborted) {
					if (overflowed) {
						overflowed = false;
						active();
						yield {
							kind: "snapshot",
							points: metrics.history(uuid, "1h"),
						} satisfies VmStatsLiveEvent;
						continue;
					}
					const next = backlog.shift();
					if (!next) {
						await new Promise<void>((resolve) => {
							wake = resolve;
							if (backlog.length > 0 || overflowed || signal?.aborted)
								resolve();
						});
						continue;
					}
					active();
					yield { kind: "point", point: next } satisfies VmStatsLiveEvent;
				}
			} finally {
				unsubscribe();
			}
		}),

	logs: authedProcedure
		.input(MachineLogsInput)
		.output(z.array(MachineLogLine))
		.query(async ({ ctx, input }) => {
			const machines = machinesOf(ctx);
			const uuid = uuidOf(machines, input.name);
			if (input.source === "events") {
				const log = ctx.services.machineLog;
				if (!log) throw new NeoError("UNAVAILABLE", "Machines are not enabled");
				return log.list(uuid, input.lines);
			}
			const at = ctx.deps.clock();
			if (input.source === "qemu") {
				// QEMU's own log of the machine, read by the root helper (2c.2). The name is the one DomainName passed above.
				if (!ctx.deps.config.features.includes("machines.qemu-log"))
					throw new NeoError("UNAVAILABLE", "The QEMU log is not enabled");
				try {
					// the log is a file of the box the machine runs on; that box's helper reads it
					const tail = await helperOn(
						ctx.deps.host.vm,
						ctx.deps.host.helper,
						machines.boxOf(input.name),
					).call("qemu.log.tail", {
						domain: input.name,
						lines: input.lines,
					});
					return tail.lines.map((message) => ({
						at,
						level: "info" as const,
						source: "qemu" as const,
						message,
					}));
				} catch (error) {
					if (error instanceof NeoError && error.code === "NOT_FOUND")
						return [
							{
								at,
								level: "info" as const,
								source: "qemu" as const,
								message: "QEMU has not written a log for this machine yet",
							},
						];
					if (error instanceof NeoError && error.code === "UNAVAILABLE")
						throw new NeoError(
							"UNAVAILABLE",
							"The QEMU log needs neo-helper (sudo systemctl status neo-helper.socket)",
						);
					throw error;
				}
			}
			const info = await machines.driver.agentInfo(input.name);
			if (!info)
				return [
					{
						at,
						level: "info" as const,
						source: "agent" as const,
						message: "The guest agent is not connected",
					},
				];
			return info.slice(0, input.lines).map((message) => ({
				at,
				level: "info" as const,
				source: "agent" as const,
				message,
			}));
		}),

	console: router({
		/** Same rules as a terminal: the transport rule and a signed-in session (refusals audited as `console.refused`). */
		ticket: consoleShellProcedure
			.input(MachineRefInput)
			.output(ConsoleTicket)
			.mutation(async ({ ctx, input }) => {
				const machines = machinesOf(ctx);
				const tickets = ctx.services.consoleTickets;
				if (!tickets)
					throw new NeoError("UNAVAILABLE", "Machines are not enabled");
				const machine = await machines.listed(input.name);
				if (!machine)
					throw new NeoError(
						"NOT_FOUND",
						`The machine ${input.name} does not exist`,
					);
				if (machine.state !== "running")
					throw new NeoError("CONFLICT", `${input.name} is not running`);
				return tickets.issue(ctx.session.id, input.name);
			}),
	}),

	export: authedProcedure
		.input(ExportInput)
		.output(z.object({ jobId: JobId }))
		.mutation(async ({ ctx, input }) => {
			const result = await startExport(
				ctx,
				machinesOf(ctx),
				input,
				ctx.deps.exportFreeBytes,
			);
			auditMachine(ctx, "machine.export", `${input.name} ${input.target}`);
			return result;
		}),

	exports: router({
		list: authedProcedure.output(z.array(ExportFile)).query(async ({ ctx }) => {
			featureOn(ctx, "machines.export");
			machinesOf(ctx);
			const dir = ctx.services.exports?.dir;
			return dir ? listExports(dir) : [];
		}),
		delete: authedProcedure
			.input(ExportFileInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				featureOn(ctx, "machines.export");
				machinesOf(ctx);
				const dir = ctx.services.exports?.dir;
				if (!dir) throw new NeoError("UNAVAILABLE", "Exports are not enabled");
				await deleteExport(dir, input.file);
				auditMachine(ctx, "machine.export.delete", input.file);
				return { ok: true as const };
			}),
	}),
});
