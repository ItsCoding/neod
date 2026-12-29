import {
	DeviceName,
	DropAddress,
	DropDeviceView,
	type DropEvent,
	DropFreezeStatus,
	DropHandoutsView,
	DropItemRemoved,
	DropItemRemoveInput,
	DropItemView,
	DropLinkAheadInput,
	DropLinkBundleInput,
	DropLinkCreated,
	DropLinkCreateInput,
	DropLinkUpdateInput,
	DropLinkView,
	DropListInput,
	DropListOutput,
	DropPublishInput,
	DropPublishingStatus,
	DropRoomCreated,
	DropRoomCreateInput,
	DropRoomUpdateInput,
	DropRoomView,
	DropSettingsChange,
	DropSettingsSchema,
	DropUsage,
	NeoError,
	OWNER_MEMBER,
	RoomDirectBody,
	type RoomEvent,
	RoomItem,
	RoomSignalBody,
	ShareFromFilesInput,
} from "@neo/shared";
import { isNull } from "drizzle-orm";
import { z } from "zod";
import { checkAccess } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context, DropParts } from "../context.js";
import { dropItem, dropUpload } from "../db/schema.js";
import { dropDisk } from "../disk/data-disks/drop.js";
import { auditPath } from "../files/routes.js";
import { readDropSettings, writeDropSettings } from "../settings/drop.js";
import {
	authedProcedure,
	requirePanelSession,
	requireTerminalShell,
	router,
	sessionActive,
} from "../trpc.js";
import { filesOf } from "./files.js";
import { Ok } from "./stub.js";

// The router of the Drop app (D1: the private history between the owner's devices). Everything here is the panel's: a token
// session is refused before anything else (`panelOnly`), so a token cannot read the history or send to a device.
// Every change is audited by id and kind; never the text of a text item.

const PANEL_ONLY = "Drop is used from the panel.";

// The pattern of the API-token router: a token session (`session.tokenId`, or a call that carries an `apiToken`) is refused before
// anything else.
const panelOnly = authedProcedure.use(({ ctx, next }) => {
	if (ctx.session.tokenId !== undefined || ctx.apiToken !== undefined)
		throw new NeoError("FORBIDDEN", PANEL_ONLY);
	return next();
});

/**
 * `shareFromFiles` reads files, so it passes the Files gate (the terminal rules) as well, after the token refusal, and needs
 * what downloading the same bytes needs: Files at `view` on this network. (The router itself is Drop's row of the rules.)
 */
const shareFromFilesProcedure = panelOnly.use(({ ctx, next }) => {
	requireTerminalShell(ctx);
	try {
		checkAccess(ctx, "files", "view");
	} catch (error) {
		ctx.services.access?.refused("files view", ctx.ip, auditActor(ctx).actor);
		throw error;
	}
	return next();
});

/** One audit row for a link that was made: what it is for and its options, never the token or the password. */
function auditLinkCreated(
	ctx: Context & { session: NonNullable<Context["session"]> },
	created: DropLinkCreated,
	kind: "download" | "upload",
	options: { expiresDays?: number; password?: string; capBytes?: number },
	extra: Record<string, unknown> = {},
): void {
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: "drop.link.create",
		target: `${kind} ${created.link.title}`,
		ip: ctx.ip,
		detail: {
			linkId: created.link.id,
			expiresAt: created.link.expiresAt,
			password: options.password !== undefined,
			...(options.capBytes !== undefined ? { capBytes: options.capBytes } : {}),
			...extra,
		},
	});
}

/** One audit row for a link that was ended. */
function auditRevoked(
	ctx: Context & { session: NonNullable<Context["session"]> },
	link: DropLinkView,
): void {
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action: "drop.link.revoke",
		target: `${link.kind} ${link.title}`,
		ip: ctx.ip,
		detail: { linkId: link.id },
	});
}

/** Where an item is handed out from besides the list. */
function handoutsOf(parts: DropParts, itemId: string): DropHandoutsView {
	return {
		copies: parts.links.copiesOf(itemId),
		links: parts.links.linksOf(itemId),
		rooms: parts.rooms.holding(itemId),
	};
}

/** What an update's audit row says: which things changed, and of the password only whether it was set or removed. */
function changeDetail(input: {
	id: string;
	password?: string | null;
	[key: string]: unknown;
}): Record<string, unknown> {
	const { id: _id, password, ...rest } = input;
	return {
		...rest,
		...(password === undefined
			? {}
			: { password: password === null ? "removed" : "set" }),
	};
}

const dropOf = (ctx: Context): DropParts => {
	const parts = ctx.services.drop;
	if (!parts) throw new NeoError("UNAVAILABLE", "Drop is not available");
	return parts;
};

/** How long a quiet subscription waits before it checks its session again. */
const RECHECK_MS = 30_000;
/** The most events one subscriber may have waiting (a stalled client loses the oldest and refetches on the next one). */
const QUEUE_MAX = 500;

type Audited = { kind: string; name: string; id: string };
const auditTarget = (item: Audited) =>
	item.kind === "text" ? `text ${item.id}` : `${item.kind} ${item.name}`;

const IdInput = z.strictObject({ id: z.string().min(1).max(100) });

export const dropRouter = router({
	/** The device of this session (made on first use). Called when the panel opens. */
	me: panelOnly.output(DropDeviceView).mutation(({ ctx }) => {
		return dropOf(ctx).devices.touch(ctx.session.id, ctx.userAgent ?? "");
	}),

	items: router({
		list: panelOnly
			.input(DropListInput)
			.output(DropListOutput)
			.query(({ ctx, input }) => dropOf(ctx).items.list(input)),

		addText: panelOnly
			.input(z.strictObject({ text: z.string().max(200_000) }))
			.output(DropItemView)
			.mutation(async ({ ctx, input }) => {
				const parts = dropOf(ctx);
				const device = parts.devices.touch(ctx.session.id, ctx.userAgent ?? "");
				const view = await parts.items.addText(input.text, {
					by: "owner",
					deviceId: device.id,
				});
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.text",
					target: `text ${view.id}`,
					ip: ctx.ip,
					detail: { size: view.size },
				});
				return view;
			}),

		keep: panelOnly
			.input(IdInput)
			.output(DropItemView)
			.mutation(({ ctx, input }) => {
				const view = dropOf(ctx).items.keep(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.keep",
					target: auditTarget(view),
					ip: ctx.ip,
				});
				return view;
			}),

		handouts: panelOnly
			.input(IdInput)
			.output(DropHandoutsView)
			.query(({ ctx, input }) => handoutsOf(dropOf(ctx), input.id)),

		remove: panelOnly
			.input(DropItemRemoveInput)
			.output(DropItemRemoved)
			.mutation(async ({ ctx, input }) => {
				const parts = dropOf(ctx);
				const view = parts.items.get(input.id);
				const now = handoutsOf(parts, input.id);
				if (input.seen) {
					const shown = new Set(input.seen);
					const more = [...now.copies, ...now.links, ...now.rooms].some(
						(one) => !shown.has(one.id),
					);
					if (more) return { ok: false, handouts: now };
				}
				// the removal begins before anything is waited for: a copy under way fails from here on
				await parts.items.remove(input.id);
				const takeBack = new Set(input.takeBack ?? []);
				const ended = [
					...now.copies.filter((copy) => takeBack.has(copy.id)),
					// a link to the file itself has nothing to hand out any more
					...parts.links.linksOf(input.id),
				];
				for (const { id } of ended) {
					auditRevoked(ctx, await parts.links.revoke(id));
				}
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.remove",
					target: view ? auditTarget(view) : input.id,
					ip: ctx.ip,
				});
				return { ok: true };
			}),
	}),

	devices: router({
		list: panelOnly
			.output(z.array(DropDeviceView))
			.query(({ ctx }) => dropOf(ctx).devices.list()),

		rename: panelOnly
			.input(
				z.strictObject({ id: z.string().min(1).max(100), name: DeviceName }),
			)
			.output(DropDeviceView)
			.mutation(({ ctx, input }) => {
				const view = dropOf(ctx).devices.rename(input.id, input.name);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.rename",
					target: view.name,
					ip: ctx.ip,
					detail: { deviceId: view.id },
				});
				return view;
			}),
	}),

	/** Puts an item on another device of the owner: its session shows a toast. */
	sendTo: panelOnly
		.input(
			z.strictObject({
				deviceId: z.string().min(1).max(100),
				itemId: z.string().min(1).max(100),
			}),
		)
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const parts = dropOf(ctx);
			// The sender is a device too, even if the panel has not said so yet.
			parts.devices.touch(ctx.session.id, ctx.userAgent ?? "");
			parts.devices.sendTo(ctx.session.id, input.deviceId, input.itemId);
			parts.items.announce(input.itemId);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "drop.send",
				target: input.itemId,
				ip: ctx.ip,
				detail: { deviceId: input.deviceId },
			});
			return { ok: true as const };
		}),

	/**
	 * A device's receipt for an item sent to it. It marks only the caller's own waiting send, so a view-only network may
	 * send it too (`access/map.ts`): a device that received something there would else be said to wait for ever.
	 */
	arrived: panelOnly
		.input(z.strictObject({ itemId: z.string().min(1).max(100) }))
		.output(Ok)
		.mutation(({ ctx, input }) => {
			const parts = dropOf(ctx);
			if (parts.devices.arrived(ctx.session.id, input.itemId)) {
				parts.items.announce(input.itemId);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.arrived",
					target: input.itemId,
					ip: ctx.ip,
				});
			}
			return { ok: true as const };
		}),

	settings: router({
		get: panelOnly
			.output(DropSettingsSchema)
			.query(({ ctx }) => readDropSettings(ctx.deps.db)),

		set: panelOnly
			.input(DropSettingsChange)
			.output(DropSettingsSchema)
			.mutation(async ({ ctx, input: { acceptPlain, ...input } }) => {
				const db = ctx.deps.db;
				const disks = ctx.services.disk?.data;
				if (input.target?.kind === "disk") {
					const { disk } = input.target;
					const about = dropDisk(input.target, disks);
					if (!disks || !about)
						throw new NeoError(
							"INVALID",
							"That data disk does not exist any more. Choose again.",
						);
					if (!about.encrypted && !acceptPlain)
						throw new NeoError(
							"INVALID",
							`The disk ${about.name} is not encrypted. Confirm that Drop may keep its files there.`,
						);
					await disks.ensureMounted(disk);
				}
				if (input.target?.kind === "nas") {
					const storage = ctx.services.storage;
					if (!storage) {
						throw new NeoError("UNAVAILABLE", "NAS shares are not available");
					}
					const share = input.target.share;
					const shares = await storage.list();
					if (!shares.some((s) => s.spec.name === share)) {
						throw new NeoError("INVALID", "That NAS share does not exist");
					}
				}
				// read after the look at the shares, and written without a pause: two saves at once both count
				const current = readDropSettings(db);
				const next = { ...current, ...input };
				const moved =
					JSON.stringify(current.target) !== JSON.stringify(next.target);
				// a disk neod has forgotten has none of them any more
				const forgotten =
					current.target.kind === "disk" && !dropDisk(current.target, disks);
				if (moved && !forgotten) {
					// Items are stored relative to the Drop folder: moving it would leave every one of them behind.
					const anyItem = db
						.select({ id: dropItem.id })
						.from(dropItem)
						.where(isNull(dropItem.deletedAt))
						.get();
					const anyUpload = db
						.select({ id: dropUpload.id })
						.from(dropUpload)
						.where(isNull(dropUpload.committedAt))
						.get();
					if (anyItem || anyUpload) {
						throw new NeoError(
							"CONFLICT",
							"Delete the items in Drop first: they stay in the folder they were saved to",
						);
					}
				}
				writeDropSettings(db, next, ctx.deps.clock());
				writeAudit(db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.settings",
					target:
						next.target.kind === "nas"
							? `nas ${next.target.share}`
							: next.target.kind === "disk"
								? `disk ${next.target.disk}`
								: "local",
					ip: ctx.ip,
					detail: {
						quotaBytes: next.quotaBytes,
						defaultCapBytes: next.defaultCapBytes,
						defaultExpiryDays: next.defaultExpiryDays,
						...(moved && acceptPlain ? { plainAccepted: true } : {}),
					},
				});
				// the file process still has a disk open that Drop does not use any more
				if (moved && current.target.kind === "disk")
					await ctx.services.drop?.storage.letGo().catch(() => {});
				return next;
			}),
	}),

	/**
	 * The public hostname of the links (D2): `<label>.<base domain>` through the Cloudflare tunnel, public, no Access. Making it
	 * or removing it needs a signed-in session; both are audited. The name is stored in the settings (`publicHostname`) so that the
	 * links, the internal API and the public service all read the same one.
	 */
	publishing: router({
		status: panelOnly.output(DropPublishingStatus).query(({ ctx }) => {
			const cloudflare = ctx.services.cloudflare;
			const hostname = readDropSettings(ctx.deps.db).publicHostname;
			if (!cloudflare) {
				return {
					hostname,
					base: null,
					reason: "Cloudflare is not available on this host",
				};
			}
			return { hostname, ...cloudflare.dropAvailability() };
		}),

		publish: panelOnly
			.input(DropPublishInput)
			.output(z.strictObject({ hostname: z.string() }))
			.mutation(async ({ ctx, input }) => {
				const cloudflare = ctx.services.cloudflare;
				if (!cloudflare) {
					throw new NeoError(
						"UNAVAILABLE",
						"Cloudflare is not available on this host",
					);
				}
				const db = ctx.deps.db;
				if (readDropSettings(db).publicHostname !== null) {
					throw new NeoError("CONFLICT", "Drop already has a public hostname");
				}
				const hostname = await cloudflare.publishDrop(input.label);
				writeDropSettings(
					db,
					{ ...readDropSettings(db), publicHostname: hostname },
					ctx.deps.clock(),
				);
				writeAudit(db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.publish",
					target: hostname,
					ip: ctx.ip,
				});
				return { hostname };
			}),

		unpublish: panelOnly.output(Ok).mutation(async ({ ctx }) => {
			const db = ctx.deps.db;
			const current = readDropSettings(db);
			// Links stay in the list but nothing serves them (no hostname: the public service refuses everything).
			await ctx.services.cloudflare?.unpublishDrop();
			writeDropSettings(
				db,
				{ ...current, publicHostname: null },
				ctx.deps.clock(),
			);
			writeAudit(db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "drop.unpublish",
				target: current.publicHostname ?? "none",
				ip: ctx.ip,
			});
			return { ok: true as const };
		}),
	}),

	/**
	 * Public links (D2). Making one that the whole internet can open needs a signed-in session once a hostname is published. The token
	 * is in the answer of `create` (in the address) and nowhere else; the audit rows say what a link is for, never how to open it.
	 */
	links: router({
		list: panelOnly
			.output(z.array(DropLinkView))
			.query(({ ctx }) => dropOf(ctx).links.list()),

		create: panelOnly
			.input(DropLinkCreateInput)
			.output(DropLinkCreated)
			.mutation(async ({ ctx, input }) => {
				const created = await dropOf(ctx).links.create(input);
				auditLinkCreated(
					ctx,
					created,
					input.kind === "download" ? "download" : "upload",
					input,
				);
				return created;
			}),

		/** A link for a file that is still being uploaded; it is the file's link when the upload is done. */
		ahead: panelOnly
			.input(DropLinkAheadInput)
			.output(DropLinkCreated)
			.mutation(async ({ ctx, input }) => {
				requirePanelSession(ctx);
				const created = await dropOf(ctx).links.ahead(input);
				auditLinkCreated(ctx, created, "download", input);
				return created;
			}),

		/** One link for several items: they are copied into one folder that goes with the link. */
		bundle: panelOnly
			.input(DropLinkBundleInput)
			.output(DropFreezeStatus)
			.mutation(async ({ ctx, input }) => {
				requirePanelSession(ctx);
				const parts = dropOf(ctx);
				const device = parts.devices.touch(ctx.session.id, ctx.userAgent ?? "");
				return parts.links.bundle(
					input,
					{ by: "owner", deviceId: device.id },
					(created) =>
						auditLinkCreated(ctx, created, "download", input, {
							items: input.itemIds.length,
						}),
				);
			}),

		revoke: panelOnly
			.input(IdInput)
			.output(DropLinkView)
			.mutation(async ({ ctx, input }) => {
				const link = await dropOf(ctx).links.revoke(input.id);
				auditRevoked(ctx, link);
				return link;
			}),

		update: panelOnly
			.input(DropLinkUpdateInput)
			.output(DropLinkView)
			.mutation(async ({ ctx, input }) => {
				const link = await dropOf(ctx).links.update(input);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.link.update",
					target: `${link.kind} ${link.title}`,
					ip: ctx.ip,
					detail: { linkId: link.id, ...changeDetail(input) },
				});
				return link;
			}),

		/** Takes an ended link out of the list. */
		forget: panelOnly
			.input(IdInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				const parts = dropOf(ctx);
				const link = parts.links.get(input.id);
				parts.links.forget(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.link.forget",
					target: link ? `${link.kind} ${link.title}` : input.id,
					ip: ctx.ip,
					detail: { linkId: input.id },
				});
				return { ok: true as const };
			}),

		/**
		 * The address of an open link, again. A mutation, though it changes nothing: it needs full access, and the answer is
		 * held by no query cache. Only the owner's own page: an address opens the link to whoever has it, so neither a token
		 * nor an Assistant run is given one.
		 */
		address: panelOnly
			.input(IdInput)
			.output(DropAddress)
			.mutation(({ ctx, input }) => {
				requirePanelSession(ctx);
				const address = dropOf(ctx).links.address(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.link.address",
					target: input.id,
					ip: ctx.ip,
					detail: { linkId: input.id },
				});
				return address;
			}),

		/**
		 * "Share link" in the Files app: the path becomes a frozen copy in Drop and a download link for it. The Files gate comes
		 * first (terminal on, transport rule, a signed-in session). A big copy answers `running`; `freezeStatus` follows it.
		 */
		shareFromFiles: shareFromFilesProcedure
			.input(ShareFromFilesInput)
			.output(DropFreezeStatus)
			.mutation(async ({ ctx, input }) => {
				const parts = dropOf(ctx);
				const service = filesOf(ctx, input);
				const device = parts.devices.touch(ctx.session.id, ctx.userAgent ?? "");
				const {
					path,
					session: _session,
					device: _device,
					server: _server,
					machine: _machine,
					...options
				} = input;
				const where = auditPath(service, path);
				return parts.links.shareFromFiles(
					service,
					path,
					options,
					{ by: "owner", deviceId: device.id, label: "Share link" },
					(created, detail) =>
						auditLinkCreated(ctx, created, "download", options, {
							...detail,
							path: where,
						}),
				);
			}),

		freezeStatus: panelOnly
			.input(z.strictObject({ jobId: z.string().min(1).max(100) }))
			.output(DropFreezeStatus)
			.query(({ ctx, input }) => dropOf(ctx).links.freezeStatus(input.jobId)),
	}),

	/**
	 * Rooms (D3): live shared rooms behind a public address. Making one that the whole internet can open needs a signed-in session, like
	 * a link. The token is in the answer of `create` (in the address) and nowhere else; the audit rows say what a room is for,
	 * never how to open it, and never what was said in it.
	 */
	rooms: router({
		list: panelOnly
			.output(z.array(DropRoomView))
			.query(({ ctx }) => dropOf(ctx).rooms.list()),

		create: panelOnly
			.input(DropRoomCreateInput)
			.output(DropRoomCreated)
			.mutation(async ({ ctx, input }) => {
				// putting the owner's items into a room hands them to others
				if (input.itemIds) requirePanelSession(ctx);
				const created = await dropOf(ctx).rooms.create(input);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.create",
					target: created.room.title,
					ip: ctx.ip,
					detail: {
						roomId: created.room.id,
						expiresAt: created.room.expiresAt,
						password: created.room.hasPassword,
						capBytes: created.room.capBytes,
						directAllowed: created.room.directAllowed,
						...(input.itemIds ? { items: input.itemIds.length } : {}),
					},
				});
				return created;
			}),

		close: panelOnly
			.input(IdInput)
			.output(DropRoomView)
			.mutation(async ({ ctx, input }) => {
				const room = await dropOf(ctx).rooms.close(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.close",
					target: room.title,
					ip: ctx.ip,
					detail: { roomId: room.id },
				});
				return room;
			}),

		update: panelOnly
			.input(DropRoomUpdateInput)
			.output(DropRoomView)
			.mutation(async ({ ctx, input }) => {
				const room = await dropOf(ctx).rooms.update(input);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.update",
					target: room.title,
					ip: ctx.ip,
					detail: { roomId: room.id, ...changeDetail(input) },
				});
				return room;
			}),

		/** Takes an ended room out of the list. */
		forget: panelOnly
			.input(IdInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const parts = dropOf(ctx);
				const room = parts.rooms.get(input.id);
				await parts.rooms.forget(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.forget",
					target: room?.title ?? input.id,
					ip: ctx.ip,
					detail: { roomId: input.id },
				});
				return { ok: true as const };
			}),

		/** The address of an open room, again (as for a link). */
		address: panelOnly
			.input(IdInput)
			.output(DropAddress)
			.mutation(({ ctx, input }) => {
				requirePanelSession(ctx);
				const address = dropOf(ctx).rooms.address(input.id);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.address",
					target: input.id,
					ip: ctx.ip,
					detail: { roomId: input.id },
				});
				return address;
			}),

		/** A text from the owner into the room: an item of the owner's history, kept, that the room shows too. */
		post: panelOnly
			.input(
				z.strictObject({
					roomId: z.string().min(1).max(100),
					text: z.string().max(200_000),
				}),
			)
			.output(RoomItem)
			.mutation(async ({ ctx, input }) => {
				const parts = dropOf(ctx);
				const device = parts.devices.touch(ctx.session.id, ctx.userAgent ?? "");
				const item = await parts.rooms.post(
					input.roomId,
					OWNER_MEMBER,
					input.text,
					device.id,
				);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.post",
					target: `text ${item.id}`,
					ip: ctx.ip,
					detail: { roomId: input.roomId, size: item.size },
				});
				return item;
			}),

		/** Direct mode: a signalling message from the owner to a member of the room. */
		signal: panelOnly
			.input(RoomSignalBody.extend({ roomId: z.string().min(1).max(100) }))
			.output(Ok)
			.mutation(({ ctx, input }) => {
				dropOf(ctx).rooms.signal(
					input.roomId,
					OWNER_MEMBER,
					input.to,
					input.data,
				);
				return { ok: true as const };
			}),

		/** Direct mode: the owner says a file went straight to a member (a name and a size). */
		direct: panelOnly
			.input(RoomDirectBody.extend({ roomId: z.string().min(1).max(100) }))
			.output(Ok)
			.mutation(({ ctx, input }) => {
				const { roomId, ...entry } = input;
				dropOf(ctx).rooms.announceDirect(roomId, OWNER_MEMBER, entry);
				writeAudit(ctx.deps.db, ctx.deps.clock(), {
					...auditActor(ctx),
					action: "drop.room.direct",
					target: entry.name,
					ip: ctx.ip,
					detail: { roomId, size: entry.size },
				});
				return { ok: true as const };
			}),

		/**
		 * The live view of one room: a snapshot, then every change, until the room closes. The owner is present in the room
		 * while a panel watches. The session is checked again before each yield and every 30 seconds.
		 */
		watch: panelOnly.input(IdInput).subscription(async function* ({
			ctx,
			input,
			signal,
		}) {
			const parts = dropOf(ctx);
			const queue: RoomEvent[] = [];
			let wake = () => {};
			let behind = false;
			const push = (event: RoomEvent) => {
				queue.push(event);
				// A client that does not keep up cannot be given a feed with holes: it is cut off, and a new subscription
				// starts with a new snapshot.
				if (queue.length > QUEUE_MAX) behind = true;
				wake();
			};
			const stop = parts.rooms.subscribe(input.id, OWNER_MEMBER, push);
			signal?.addEventListener("abort", () => wake());
			try {
				while (!signal?.aborted) {
					if (!ctx.session || !sessionActive(ctx, ctx.session)) {
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					}
					if (behind) {
						throw new NeoError("UNAVAILABLE", "The room view fell behind");
					}
					// A room that ran out is not closed by anybody: the owner's view ends with it.
					if (!parts.rooms.active(input.id)) {
						const over: RoomEvent = { type: "closed" };
						yield over;
						return;
					}
					const next = queue.shift();
					if (next) {
						yield next;
						if (next.type === "closed") return;
						continue;
					}
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, RECHECK_MS);
						wake = () => {
							clearTimeout(timer);
							resolve();
						};
						if (signal?.aborted || queue.length > 0) wake();
					});
				}
			} finally {
				stop();
			}
		}),
	}),

	usage: panelOnly.output(DropUsage).query(async ({ ctx }) => {
		const parts = dropOf(ctx);
		const { usedBytes, quotaBytes } = await parts.storage.usage();
		const target = readDropSettings(ctx.deps.db).target.kind;
		// As of the last clean-up run; only a NAS share and a data disk have folders neo leaves alone.
		const unknownFolders =
			target === "local" ? 0 : parts.cleanup.unknownFolders();
		try {
			const root = await parts.storage.root();
			return {
				usedBytes,
				quotaBytes,
				target,
				unknownFolders,
				encrypted: root.encrypted,
				encryptionNote: root.encrypted
					? null
					: root.kind === "nas"
						? "not encrypted (NAS share)"
						: root.kind === "disk"
							? "not encrypted (data disk)"
							: "not encrypted (state lock off)",
			};
		} catch (error) {
			// A share that does not answer must not hide the numbers.
			return {
				usedBytes,
				quotaBytes,
				target,
				unknownFolders,
				encrypted: false,
				encryptionNote:
					error instanceof NeoError
						? error.message
						: "The Drop folder is not available",
			};
		}
	}),

	/**
	 * Every change of the history and the devices, for every session; `sendTo` only for the session of the device it names. The
	 * session is checked again before each yield and, while nothing happens, every 30 seconds.
	 */
	watch: panelOnly.subscription(async function* ({ ctx, signal }) {
		const parts = dropOf(ctx);
		const queue: DropEvent[] = [];
		let wake = () => {};
		const push = (event: DropEvent) => {
			queue.push(event);
			if (queue.length > QUEUE_MAX) queue.shift();
			wake();
		};
		// Before the listeners: the other pages are told that this device is open now, this one has nothing to reload.
		const detach = parts.devices.attach(ctx.session.id);
		const offs = [
			parts.events.on("item.added", (item) =>
				push({ type: "item.added", item }),
			),
			parts.events.on("item.changed", (item) =>
				push({ type: "item.changed", item }),
			),
			parts.events.on("item.panel", (item) =>
				push({ type: "item.changed", item }),
			),
			parts.events.on("item.removed", (id) =>
				push({ type: "item.removed", id }),
			),
			parts.events.on("devices", () => push({ type: "devices" })),
			parts.events.on("links", () => {
				// one that waits says the same: a stalled page loses no other event to a crowd of these
				if (!queue.some((e) => e.type === "links")) push({ type: "links" });
			}),
			parts.events.on("device.sendTo", (event) => {
				const mine = parts.devices.bySession(ctx.session.id);
				if (!mine || mine.id !== event.deviceId) return;
				const item = parts.items.get(event.itemId);
				if (item) push({ type: "sendTo", item, from: event.from });
			}),
		];
		signal?.addEventListener("abort", () => wake());
		// What was sent while no page of this device was open, or was never acknowledged.
		for (const waiting of parts.devices.pendingFor(ctx.session.id)) {
			const item = parts.items.get(waiting.itemId);
			if (item) push({ type: "sendTo", item, from: waiting.from });
		}
		try {
			while (!signal?.aborted) {
				// The context was built when the socket opened: a revoked or expired session must not keep receiving.
				if (!ctx.session || !sessionActive(ctx, ctx.session)) {
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				}
				const next = queue.shift();
				if (next) {
					yield next;
					continue;
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, RECHECK_MS);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
					if (signal?.aborted || queue.length > 0) wake();
				});
			}
		} finally {
			for (const off of offs) off();
			detach();
		}
	}),
});
