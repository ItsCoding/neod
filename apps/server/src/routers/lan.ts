import { hostname } from "node:os";
import {
	GraphPositionInput,
	LanAddInput,
	LanDevice,
	LanGraphPositions,
	LanPresence,
	LanSettings,
	LanTopology,
	LanUpdateInput,
	MacInput,
	NeoError,
	WakeState,
} from "@neo/shared";
import { z } from "zod";
import { levelsOn } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { readGraph } from "../lan/settings.js";
import { resetPositions, setPosition } from "../lan/store.js";
import {
	buildTopology,
	createSourceCache,
	type SourceCache,
} from "../lan/topology.js";
import { authedProcedure, router } from "../trpc.js";

/** With the feature off the whole router does not exist as far as the caller can tell. */
function partsOf(ctx: Context) {
	const parts = ctx.services.lan;
	if (!ctx.deps.config.features.includes("activity") || !parts)
		throw new NeoError("NOT_FOUND", "Not found");
	return parts;
}

/**
 * `lan.<action>`: the MAC address of the device, or the kind of the graph node. Names, notes and addresses never go into the
 * audit text.
 */
const audit = (ctx: Context, action: string, target?: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: `lan.${action}`,
		target,
		ip: ctx.ip,
	});

/**
 * What a graph move puts in the audit row: the MAC for a device (`device:<mac>`), and for every other node only its kind
 * (`vm`, `docker`, `peer`, `seg`, `internet`, `router`, `neo`): the rest of the id is a machine, network or tailnet peer name.
 */
function auditNodeTarget(id: string): string {
	if (id.startsWith("device:")) return id;
	const colon = id.indexOf(":");
	return colon === -1 ? id : id.slice(0, colon);
}

const topologyCaches = new WeakMap<object, SourceCache>();

export const lanRouter = router({
	devices: authedProcedure
		.output(z.array(LanDevice))
		.query(({ ctx }) => partsOf(ctx).service.devices()),

	device: authedProcedure
		.input(MacInput)
		.output(LanDevice)
		.query(({ ctx, input }) => {
			const device = partsOf(ctx).service.device(input.mac);
			if (!device)
				throw new NeoError("NOT_FOUND", "That device is not in the list.");
			return device;
		}),

	topology: authedProcedure.output(LanTopology).query(({ ctx }) => {
		const { service } = partsOf(ctx);
		const { services, deps } = ctx;
		// The topology shows what other apps know (VMs, Docker networks, Tailscale peers): their details stay out for a caller
		// whose network has that app hidden. Peers are read by `network.tailscale.status`, which map.ts files under `publishing`.
		const levels = levelsOn(deps.db, ctx.network);
		// One cache per LAN service: the slow reads (machine details, Docker, Tailscale) are shared by every caller and poll.
		let cache = topologyCaches.get(service);
		if (!cache) {
			cache = createSourceCache();
			topologyCaches.set(service, cache);
		}
		return buildTopology(
			{
				cache,
				lan: service,
				interfaces: () => deps.host.lan.interfaces(),
				hostname,
				machines: services.machines,
				docker: services.dockerServices?.networks,
				stacks: services.stacks,
				tailscale: () => deps.host.tailscale.status(),
			},
			{
				machines: levels.machines === "hidden",
				docker: levels.docker === "hidden",
				tailnet: levels.publishing === "hidden",
			},
		);
	}),

	settings: authedProcedure
		.output(LanSettings)
		.query(({ ctx }) => partsOf(ctx).service.settings()),

	presence: authedProcedure
		.input(MacInput)
		.output(LanPresence)
		.query(({ ctx, input }) => partsOf(ctx).service.presenceOf(input.mac)),

	wakeState: authedProcedure
		.input(MacInput)
		.output(WakeState)
		.query(({ ctx, input }) => partsOf(ctx).service.wakeState(input.mac)),

	/** The places of the graph nodes that are not devices; a device's place is on the device. */
	graph: authedProcedure
		.output(LanGraphPositions)
		.query(({ ctx }) => (partsOf(ctx), readGraph(ctx.deps.db))),

	add: authedProcedure
		.input(LanAddInput)
		.output(LanDevice)
		.mutation(({ ctx, input }) => {
			const device = partsOf(ctx).service.add(input);
			audit(ctx, "device.add", device.mac);
			return device;
		}),

	update: authedProcedure
		.input(LanUpdateInput)
		.output(LanDevice)
		.mutation(({ ctx, input }) => {
			const device = partsOf(ctx).service.update(input);
			audit(ctx, "device.update", device.mac);
			return device;
		}),

	remove: authedProcedure.input(MacInput).mutation(({ ctx, input }) => {
		partsOf(ctx).service.remove(input.mac);
		audit(ctx, "device.remove", input.mac);
	}),

	setSettings: authedProcedure
		.input(LanSettings)
		.output(LanSettings)
		.mutation(({ ctx, input }) => {
			const { service } = partsOf(ctx);
			service.setSettings(input);
			audit(ctx, "settings.set");
			return service.settings();
		}),

	/** Sends the magic packet; a device that is online already gets nothing and no audit row. */
	wake: authedProcedure
		.input(MacInput)
		.output(z.object({ status: z.enum(["sent", "alreadyOnline"]) }))
		.mutation(async ({ ctx, input }) => {
			const result = await partsOf(ctx).service.wake(input.mac);
			if (result.status === "sent") audit(ctx, "device.wake", input.mac);
			return result;
		}),

	setPosition: authedProcedure
		.input(GraphPositionInput)
		.mutation(({ ctx, input }) => {
			partsOf(ctx);
			if (
				!setPosition(ctx.deps.db, input.id, input.x, input.y, ctx.deps.clock())
			)
				throw new NeoError("INVALID", "That position could not be saved.");
			audit(ctx, "graph.set", auditNodeTarget(input.id));
		}),

	resetLayout: authedProcedure.mutation(({ ctx }) => {
		partsOf(ctx);
		resetPositions(ctx.deps.db);
		audit(ctx, "graph.reset");
	}),
});
