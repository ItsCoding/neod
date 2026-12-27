import { EventEmitter } from "node:events";
import type {
	DropItemView,
	RoomDirect,
	RoomItem,
	RoomMember,
} from "@neo/shared";

/** What the Drop module announces in this process. The `room.*` events carry the room's id first. */
export interface DropEventMap {
	/** An item of a room appeared or changed (the same event: a client replaces the item with that id). */
	"room.item": [roomId: string, item: RoomItem];
	/** An item of a room was deleted. */
	"room.removed": [roomId: string, itemId: string];
	"room.presence": [roomId: string, members: RoomMember[]];
	"room.direct": [roomId: string, direct: RoomDirect];
	/** A signalling message of direct mode, for the member `to` of the room (`from` is a member's id or the owner's). */
	"room.signal": [
		roomId: string,
		message: { from: string; to: string; data: string },
	];
	"room.closed": [roomId: string];
	/** Direct mode of the room was turned off, or on again. */
	"room.directOff": [roomId: string];
	"room.directOn": [roomId: string];
	/** The room's password changed: what the old one opened ends. */
	"room.rekeyed": [roomId: string];
	/** An upload became the item `itemId`. */
	"upload.committed": [uploadId: string, itemId: string];
	"item.added": [view: DropItemView];
	"item.changed": [view: DropItemView];
	/** Only what the panel is told of an item changed (a send, its date): the rooms are not told. */
	"item.panel": [view: DropItemView];
	"item.removed": [id: string];
	/** The owner chose "Send to" for one device: only that device's session may see this. */
	"device.sendTo": [
		event: {
			deviceId: string;
			itemId: string;
			from: { deviceId: string; name: string };
		},
	];
	/** The set of devices or a device's name changed. */
	devices: [];
	/** A link or a room was made, changed, ended or used. */
	links: [];
}

/** A small typed event bus (the history, the devices and the rooms of Drop). A listener that throws does not stop the others. */
export class DropEvents {
	private readonly emitter = new EventEmitter();

	constructor() {
		this.emitter.setMaxListeners(0);
	}

	/** Subscribes; the return value unsubscribes. */
	on<K extends keyof DropEventMap>(
		event: K,
		listener: (...args: DropEventMap[K]) => void,
	): () => void {
		const guarded = (...args: DropEventMap[K]) => {
			try {
				listener(...args);
			} catch {
				// A broken subscriber must not break the module that announced the event.
			}
		};
		this.emitter.on(event, guarded as (...a: unknown[]) => void);
		return () => {
			this.emitter.off(event, guarded as (...a: unknown[]) => void);
		};
	}

	emit<K extends keyof DropEventMap>(event: K, ...args: DropEventMap[K]): void {
		this.emitter.emit(event, ...args);
	}
}
