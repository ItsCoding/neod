import {
	DeviceName,
	type DropDeviceView,
	type DropSendView,
} from "@neo/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropDevice, dropSend } from "../db/schema.js";
import { DropError } from "./errors.js";
import type { DropEvents } from "./events.js";
import { liveItem, newDropId } from "./view.js";

export interface DropDevicesDeps {
	db: Db;
	events: DropEvents;
	/** Whether a session is still live (`auth.isActive`). */
	isActive: (sessionId: string) => boolean;
	clock: () => number;
}

/** A name for a device from its user agent: the platform the owner will recognise. */
export function deviceNameFromUserAgent(userAgent: string): string {
	if (/iPhone|iPod/i.test(userAgent)) return "iPhone";
	if (/iPad/i.test(userAgent)) return "iPad";
	if (/Android/i.test(userAgent)) return "Android";
	if (/Windows/i.test(userAgent)) return "Windows PC";
	if (/Macintosh|Mac OS X/i.test(userAgent)) return "Mac";
	return "Browser";
}

type DeviceRow = typeof dropDevice.$inferSelect;

/**
 * The owner's devices: every signed-in session that opens Drop is one, with a name the owner can change. Several sessions of
 * one kind of device get numbered default names ("iPhone", "iPhone 2"), so "Send to" tells them apart. What was sent to one
 * of them is remembered here, until its item goes.
 */
export class DropDevices {
	/** How many pages of each session listen right now. In memory: after a restart the pages connect again. */
	private readonly pages = new Map<string, number>();

	constructor(private readonly deps: DropDevicesDeps) {}

	private view(row: DeviceRow): DropDeviceView {
		return {
			id: row.id,
			name: row.name,
			createdAt: row.createdAt,
			lastSeenAt: row.lastSeenAt,
			open: this.pages.has(row.sessionId),
		};
	}

	/** Marks a session as having neod open until the returned function is called. */
	attach(sessionId: string): () => void {
		const before = this.pages.get(sessionId) ?? 0;
		this.pages.set(sessionId, before + 1);
		if (before === 0) this.deps.events.emit("devices");
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const left = (this.pages.get(sessionId) ?? 1) - 1;
			if (left > 0) {
				this.pages.set(sessionId, left);
				return;
			}
			this.pages.delete(sessionId);
			this.deps.events.emit("devices");
		};
	}

	/** The device of a session, made on first use; its last-seen time moves forward. */
	touch(sessionId: string, userAgent: string): DropDeviceView {
		const now = this.deps.clock();
		const existing = this.bySession(sessionId);
		if (existing) {
			this.deps.db
				.update(dropDevice)
				.set({ lastSeenAt: now })
				.where(eq(dropDevice.id, existing.id))
				.run();
			return this.view({ ...existing, lastSeenAt: now });
		}
		const ua = userAgent.slice(0, 300);
		const row: DeviceRow = {
			id: newDropId(),
			sessionId,
			name: this.freshName(deviceNameFromUserAgent(ua)),
			userAgent: ua,
			createdAt: now,
			lastSeenAt: now,
		};
		this.deps.db.insert(dropDevice).values(row).run();
		this.deps.events.emit("devices");
		return this.view(row);
	}

	rename(id: string, name: string): DropDeviceView {
		const parsed = DeviceName.safeParse(name);
		if (!parsed.success) {
			throw new DropError("bad-input", "A device name has 1 to 40 characters");
		}
		const row = this.get(id);
		if (!row) throw new DropError("not-found", "No such device");
		this.deps.db
			.update(dropDevice)
			.set({ name: parsed.data })
			.where(eq(dropDevice.id, id))
			.run();
		this.deps.events.emit("devices");
		return this.view({ ...row, name: parsed.data });
	}

	/** The devices whose session is live, newest first. */
	list(): DropDeviceView[] {
		return this.deps.db
			.select()
			.from(dropDevice)
			.orderBy(desc(dropDevice.lastSeenAt), desc(dropDevice.createdAt))
			.all()
			.filter((row) => this.deps.isActive(row.sessionId))
			.map((row) => this.view(row));
	}

	get(id: string): DeviceRow | undefined {
		return this.deps.db
			.select()
			.from(dropDevice)
			.where(eq(dropDevice.id, id))
			.get();
	}

	bySession(sessionId: string): DeviceRow | undefined {
		return this.deps.db
			.select()
			.from(dropDevice)
			.where(eq(dropDevice.sessionId, sessionId))
			.get();
	}

	/** Puts an item on one device: its session sees a toast with Download and Copy. The target must be another live device. */
	sendTo(fromSessionId: string, deviceId: string, itemId: string): void {
		const from = this.bySession(fromSessionId);
		const target = this.get(deviceId);
		if (!from) throw new DropError("not-found", "This device is not known yet");
		if (!target || !this.deps.isActive(target.sessionId)) {
			throw new DropError("not-found", "No such device");
		}
		if (target.id === from.id) {
			throw new DropError("bad-input", "That is this device");
		}
		if (!liveItem(this.deps.db, itemId)) {
			throw new DropError("not-found", "No such item");
		}
		const sent = {
			deviceName: target.name,
			fromId: from.id,
			fromName: from.name,
			sentAt: this.deps.clock(),
			arrivedAt: null,
		};
		this.deps.db
			.insert(dropSend)
			.values({ itemId, deviceId: target.id, ...sent })
			.onConflictDoUpdate({
				target: [dropSend.itemId, dropSend.deviceId],
				set: sent,
			})
			.run();
		this.deps.events.emit("device.sendTo", {
			deviceId: target.id,
			itemId,
			from: { deviceId: from.id, name: from.name },
		});
	}

	/** A session's device says it got an item that was sent to it. True when that was news. */
	arrived(sessionId: string, itemId: string): boolean {
		const device = this.bySession(sessionId);
		if (!device) return false;
		return (
			this.deps.db
				.update(dropSend)
				.set({ arrivedAt: this.deps.clock() })
				.where(
					and(
						eq(dropSend.itemId, itemId),
						eq(dropSend.deviceId, device.id),
						isNull(dropSend.arrivedAt),
					),
				)
				.run().changes > 0
		);
	}

	/** What was sent to a session's device and it has not said it got, oldest first. */
	pendingFor(
		sessionId: string,
	): { itemId: string; from: { deviceId: string; name: string } }[] {
		const device = this.bySession(sessionId);
		if (!device) return [];
		return this.deps.db
			.select()
			.from(dropSend)
			.where(and(eq(dropSend.deviceId, device.id), isNull(dropSend.arrivedAt)))
			.orderBy(asc(dropSend.sentAt))
			.all()
			.map((row) => ({
				itemId: row.itemId,
				from: { deviceId: row.fromId, name: row.fromName },
			}));
	}

	/**
	 * The sends of each of these items. One that still waits is told only while its device can still come (its session is
	 * live); one that arrived is told for as long as the item is there.
	 */
	sendsOf(itemIds: string[]): Map<string, DropSendView[]> {
		const of = new Map<string, DropSendView[]>();
		if (itemIds.length === 0) return of;
		const rows = this.deps.db
			.select({ send: dropSend, device: dropDevice })
			.from(dropSend)
			.leftJoin(dropDevice, eq(dropDevice.id, dropSend.deviceId))
			.where(inArray(dropSend.itemId, itemIds))
			.orderBy(asc(dropSend.sentAt), asc(dropSend.deviceId))
			.all();
		for (const { send, device } of rows) {
			const reachable = device !== null && this.deps.isActive(device.sessionId);
			if (send.arrivedAt === null && !reachable) continue;
			const list = of.get(send.itemId) ?? [];
			list.push({
				deviceId: send.deviceId,
				deviceName: device?.name ?? send.deviceName,
				sentAt: send.sentAt,
				arrivedAt: send.arrivedAt,
			});
			of.set(send.itemId, list);
		}
		return of;
	}

	/** Whether a send of this item still waits for a device that can come. */
	waitsFor(itemId: string): boolean {
		return (
			this.sendsOf([itemId])
				.get(itemId)
				?.some((send) => send.arrivedAt === null) === true
		);
	}

	private freshName(base: string): string {
		const taken = new Set(
			this.deps.db
				.select({ name: dropDevice.name })
				.from(dropDevice)
				.all()
				.map((r) => r.name),
		);
		if (!taken.has(base)) return base;
		for (let n = 2; n < 1000; n++) {
			if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
		}
		return base;
	}
}
