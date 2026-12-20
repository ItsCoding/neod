import {
	type BackupDefaultsGroup,
	DockerBackupSchedule,
	GroupSchedule,
	type ItemDefaults,
	RetentionPolicy,
} from "@neo/shared";
import type { Db } from "../../db/open.js";
import { readDockerBackup, writeDockerBackup } from "../docker/settings.js";
import { BackupStore } from "../store.js";
import {
	ownDefaultsSavedAt,
	readOwnDefaults,
	writeOwnDefaults,
} from "./store.js";

/**
 * The four groups of defaults an item without its own schedule follows: machines (the VM defaults of Settings), stacks (the Docker
 * schedule), neo and folders-and-servers (the items layer's own). Each group keeps its numbers where it always did; this reads and
 * writes them in one shape (time, days, retention).
 */
export class GroupDefaults {
	private readonly machines: BackupStore;

	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {
		this.machines = new BackupStore(db);
	}

	get(group: BackupDefaultsGroup): GroupSchedule {
		if (group === "machines") {
			const d = this.machines.defaults();
			return { at: d.at, days: d.days, retention: d.retention };
		}
		if (group === "stacks") {
			const s = readDockerBackup(this.db);
			return {
				at: s.schedule.at,
				days: s.schedule.days,
				retention: s.retention,
			};
		}
		return readOwnDefaults(this.db)[group];
	}

	/** When the defaults the items layer owns (neo, folders and servers) were last saved. */
	ownSavedAt(): number {
		return ownDefaultsSavedAt(this.db);
	}

	all(): ItemDefaults {
		return {
			machines: this.get("machines"),
			stacks: this.get("stacks"),
			neo: this.get("neo"),
			"folders-servers": this.get("folders-servers"),
		};
	}

	set(group: BackupDefaultsGroup, schedule: GroupSchedule): GroupSchedule {
		const next = GroupSchedule.parse(schedule);
		const now = this.clock();
		if (group === "machines") {
			this.machines.setDefaults({ ...this.machines.defaults(), ...next }, now);
		} else if (group === "stacks") {
			const s = readDockerBackup(this.db);
			const changed =
				s.schedule.at !== next.at ||
				s.schedule.days.join() !== next.days.join();
			writeDockerBackup(
				this.db,
				{
					...s,
					schedule: DockerBackupSchedule.parse({
						...s.schedule,
						at: next.at,
						days: next.days,
					}),
					retention: RetentionPolicy.parse(next.retention),
					// a time of day before the change waits for the next one, as when the schedule is saved on the Docker page
					savedAt: changed ? now : s.savedAt,
				},
				now,
			);
		} else writeOwnDefaults(this.db, group, next, now);
		return this.get(group);
	}
}
