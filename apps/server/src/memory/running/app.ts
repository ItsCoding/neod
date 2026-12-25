import {
	type MemoryNotesStatus,
	type MemoryNotesWho,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryDevice } from "../../db/schema.js";
import {
	readNotesSettings,
	writeNotesException,
	writeNotesWho,
} from "./settings.js";

// What the screens ask about running notes.

export interface RunningApp {
	status(): MemoryNotesStatus;
	set(who: MemoryNotesWho): MemoryNotesStatus;
	/** Throws `NeoError` NOT_FOUND for a computer neod never had. */
	except(device: string, excepted: boolean): MemoryNotesStatus;
}

export function createRunningApp(deps: {
	db: Db;
	clock: () => number;
	/** Whether neod draws facts now: notes "on neod" come with that call. */
	draws(): boolean;
}): RunningApp {
	const { db, clock } = deps;
	const status = (): MemoryNotesStatus => ({
		...readNotesSettings(db),
		draws: deps.draws(),
	});
	return {
		status,
		set(who) {
			writeNotesWho(db, who, clock());
			return status();
		},
		except(device, excepted) {
			const known = db
				.select({ id: memoryDevice.id })
				.from(memoryDevice)
				.where(eq(memoryDevice.id, device))
				.get();
			if (!known) throw new NeoError("NOT_FOUND", "No such computer");
			writeNotesException(db, device, excepted, clock());
			return status();
		},
	};
}
