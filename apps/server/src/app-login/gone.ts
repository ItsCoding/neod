import { randomBytes } from "node:crypto";
import {
	chownSync,
	closeSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PersonId } from "@neo/shared";
import { eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import {
	appGrant,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
} from "../db/schema.js";
import { createRecords } from "./public/records.js";

// Who was switched off or removed, kept beside the database and in no backup. After a restore of an older database on the
// same disk, neod puts these states back at its start. It only ever closes: nobody gets in through this file.

const FILE = "app-login-gone.json";

const Gone = z.strictObject({
	version: z.literal(1),
	gone: z.array(
		z.strictObject({
			id: PersonId,
			email: z.string(),
			shortName: z.string(),
			state: z.enum(["off", "removed"]),
		}),
	),
});

/** Null for a database that lives in memory only. */
export function goneFileOf(db: Db): string | null {
	const database = db.$client.name;
	return database === "" || database === ":memory:"
		? null
		: join(dirname(database), FILE);
}

/** Writes the list, whole or not at all, 0600 and owned as the database is: the command line runs as root. */
export function writeGone(
	db: Db,
	file: string,
	own: (path: string) => void = (path) => {
		if (process.getuid?.() !== 0) return;
		const database = statSync(db.$client.name);
		chownSync(path, database.uid, database.gid);
	},
): void {
	const gone = db
		.select({
			id: appPerson.id,
			email: appPerson.email,
			shortName: appPerson.shortName,
			state: appPerson.state,
		})
		.from(appPerson)
		.where(
			sql`${appPerson.kind} = 'guest' and ${inArray(appPerson.state, ["off", "removed"])}`,
		)
		.all()
		.map((row) => ({ ...row, email: row.email ?? "" }));
	const temporary = `${file}.${randomBytes(6).toString("hex")}`;
	try {
		const fd = openSync(temporary, "wx", 0o600);
		try {
			writeSync(fd, JSON.stringify({ version: 1, gone }));
		} finally {
			closeSync(fd);
		}
		own(temporary);
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function read(file: string): z.infer<typeof Gone>["gone"] {
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`${file} cannot be read.`);
	}
	try {
		return Gone.parse(JSON.parse(content)).gone;
	} catch {
		// nothing of the content in the message: it names people
		throw new Error(`${file} cannot be read.`);
	}
}

/** Puts the listed states back; returns how many guests changed. Throws, changing nothing, for a file that is no list. */
export function applyGone(db: Db, file: string, now: number): number {
	const gone = read(file);
	return db.transaction(() => {
		let changed = 0;
		for (const entry of gone) {
			const row = db
				.select({ kind: appPerson.kind, state: appPerson.state })
				.from(appPerson)
				.where(eq(appPerson.id, entry.id))
				.get();
			if (row?.kind === "owner") continue;
			if (row === undefined) {
				// added and removed after the backup: kept as removed, so that the e-mail and the short name stay refused
				if (entry.state !== "removed") continue;
				const taken = db
					.select({ id: appPerson.id })
					.from(appPerson)
					.where(
						or(
							sql`${appPerson.email} = ${entry.email} COLLATE NOCASE`,
							sql`${appPerson.shortName} = ${entry.shortName} COLLATE NOCASE`,
						),
					)
					.get();
				if (taken) continue;
				db.insert(appPerson)
					.values({
						id: entry.id,
						kind: "guest",
						shortName: entry.shortName,
						email: entry.email,
						displayName: entry.shortName,
						state: "removed",
						createdAt: now,
						updatedAt: now,
					})
					.run();
				changed += 1;
				continue;
			}
			// `removed` wins over every state, `off` over `active` and `invited`
			if (row.state === "removed" || row.state === entry.state) continue;
			db.update(appPerson)
				.set({ state: entry.state, updatedAt: now })
				.where(eq(appPerson.id, entry.id))
				.run();
			db.delete(appGrant).where(eq(appGrant.personId, entry.id)).run();
			db.delete(appSession).where(eq(appSession.personId, entry.id)).run();
			db.delete(appInvite).where(eq(appInvite.personId, entry.id)).run();
			createRecords(db, () => now).endFor(entry.id);
			if (entry.state === "removed")
				db.delete(appPasskey).where(eq(appPasskey.personId, entry.id)).run();
			changed += 1;
		}
		return changed;
	});
}

/**
 * What `createGuests` calls after a change of somebody's state. The change has happened by then, so a list that cannot be
 * written fails nothing: it is said.
 */
export function keepGone(
	db: Db,
	report: (line: string) => void = (line) =>
		void process.stderr.write(`${line}\n`),
): () => void {
	return () => {
		const file = goneFileOf(db);
		if (!file) return;
		try {
			writeGone(db, file);
		} catch (error) {
			report(
				`neod: the list of switched off guests was not written (${(error as NodeJS.ErrnoException).code ?? "unknown"}): after a restore, switch them off again.`,
			);
		}
	};
}
