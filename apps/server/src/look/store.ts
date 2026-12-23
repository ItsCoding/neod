import {
	BoxName,
	Color,
	HexColor,
	LOOK_CUSTOM_MAX,
	MachineUuid,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// How things look, as the owner picked it: this server's name and colour, the colours of machines, and the owner's own colours.
// All of it is in the `setting` table. Every value is checked again when it is read: a broken one reads as "nothing picked",
// never as an error.

/** The colour of this server until the owner picks one. */
export const LOCAL_DEFAULT_COLOR: Color = "blue";

const LOCAL = "look.local";
const MACHINES = "look.machines";
const CUSTOM = "look.custom";

/** What the owner picked for this server; absent: the host name, and blue. */
export interface LocalLook {
	name?: string;
	color?: Color;
}

const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

export class LookStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number = Date.now,
	) {}

	#read(key: string): unknown {
		try {
			return this.db.select().from(setting).where(eq(setting.key, key)).get()
				?.value;
		} catch {
			// text that is not JSON
			return undefined;
		}
	}

	#write(key: string, value: unknown): void {
		const updatedAt = this.clock();
		this.db
			.insert(setting)
			.values({ key, value, updatedAt })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt },
			})
			.run();
	}

	// ---- this server ----

	local(): LocalLook {
		const stored = record(this.#read(LOCAL));
		const name = BoxName.safeParse(stored.name);
		const color = Color.safeParse(stored.color);
		return {
			...(name.success ? { name: name.data } : {}),
			...(color.success ? { color: color.data } : {}),
		};
	}

	/**
	 * Stores what was changed, so that what the owner never touched stays unpicked: the name that is shown already is left as it
	 * is (and follows the host name while none was picked), the host name itself means "none picked", and the same goes for the
	 * colour that is shown already. No name: the name stays.
	 */
	renameLocal(input: { name?: string; color: Color }, hostName: string): void {
		const next = this.local();
		const name =
			input.name === undefined ? undefined : BoxName.parse(input.name);
		const color = Color.parse(input.color);
		if (name !== undefined && name !== (next.name ?? hostName)) {
			if (name === hostName) delete next.name;
			else next.name = name;
		}
		if (color !== (next.color ?? LOCAL_DEFAULT_COLOR)) next.color = color;
		this.#write(LOCAL, next);
	}

	// ---- machines, by their UUID (a rename or a move keeps it) ----

	machineColors(): Map<string, Color> {
		const out = new Map<string, Color>();
		for (const [uuid, value] of Object.entries(record(this.#read(MACHINES)))) {
			const color = Color.safeParse(value);
			if (color.success && MachineUuid.safeParse(uuid).success)
				out.set(uuid, color.data);
		}
		return out;
	}

	/** Null: the machine is shown like its box again (its entry goes). */
	setMachineColor(uuid: string, color: Color | null): void {
		const colors = this.machineColors();
		if (color === null) {
			if (!colors.delete(uuid)) return;
		} else colors.set(MachineUuid.parse(uuid), Color.parse(color));
		this.#write(MACHINES, Object.fromEntries(colors));
	}

	// ---- the owner's own colours ----

	custom(): HexColor[] {
		const stored = this.#read(CUSTOM);
		if (!Array.isArray(stored)) return [];
		const good = stored.filter(
			(value): value is HexColor => HexColor.safeParse(value).success,
		);
		return [...new Set(good)].slice(0, LOOK_CUSTOM_MAX);
	}

	/** Adds a colour at the end (one that is there already stays where it is). */
	addCustom(color: HexColor): HexColor[] {
		const list = this.custom();
		const added = HexColor.parse(color);
		if (list.includes(added)) return list;
		if (list.length >= LOOK_CUSTOM_MAX)
			throw new NeoError(
				"CONFLICT",
				`${LOOK_CUSTOM_MAX} colours of your own are saved. Remove one first.`,
			);
		list.push(added);
		this.#write(CUSTOM, list);
		return list;
	}

	/** Takes it off the list; what uses the colour keeps it. */
	removeCustom(color: HexColor): HexColor[] {
		const list = this.custom();
		const left = list.filter((c) => c !== color);
		if (left.length !== list.length) this.#write(CUSTOM, left);
		return left;
	}
}
