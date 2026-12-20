import { DeviceName, type DropDeviceView } from "@neo/shared";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { dropDevice } from "../db/schema.js";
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

const view = (row: DeviceRow): DropDeviceView => ({
	id: row.id,
	name: row.name,
	createdAt: row.createdAt,
	lastSeenAt: row.lastSeenAt,
});

/**
 * The owner's devices: every signed-in session that opens Drop is one, with a name the owner can change. Several sessions of
 * one kind of device get numbered default names ("iPhone", "iPhone 2"), so "Send to" tells them apart.
 */
export class DropDevices {
	constructor(private readonly deps: DropDevicesDeps) {}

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
			return view({ ...existing, lastSeenAt: now });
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
		return view(row);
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
		return view({ ...row, name: parsed.data });
	}

	/** The devices whose session is live, newest first. */
	list(): DropDeviceView[] {
		return this.deps.db
			.select()
			.from(dropDevice)
			.orderBy(desc(dropDevice.lastSeenAt), desc(dropDevice.createdAt))
			.all()
			.filter((row) => this.deps.isActive(row.sessionId))
			.map(view);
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
		this.deps.events.emit("device.sendTo", {
			deviceId: target.id,
			itemId,
			from: { deviceId: from.id, name: from.name },
		});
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
