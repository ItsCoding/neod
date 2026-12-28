import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryId, MemoryLocalId } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The switches "Keep to itself", beside the list of decisions and in no backup, so that a database a restore brought
// back does not share again what was kept. A file of its own: an older neod reads the list of decisions and would take a
// line it does not know for damage.

const ApartEntry = z.object({
	project: MemoryId,
	/** The folders the project and those of its repository had. */
	folders: z.array(z.object({ device: MemoryId, folder: MemoryLocalId })),
	apart: z.boolean(),
	at: z.number().int(),
});
export type ApartEntry = z.infer<typeof ApartEntry>;

const UNKNOWN = "memory.apartUnknown";

/** True while the switches cannot be read: then every project is kept to itself. */
export const apartUnknown = (db: Db): boolean =>
	db.select().from(setting).where(eq(setting.key, UNKNOWN)).get()?.value ===
	true;

export function noteApartUnknown(db: Db, value: boolean, now: number): void {
	db.insert(setting)
		.values({ key: UNKNOWN, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

export interface ApartList {
	/** The file or a line of it could not be read or written, so that a switch may be missing. */
	damaged(): boolean;
	/** Writes the list anew with what can be read, keeping a damaged one beside it. Throws when it cannot. */
	begin(): void;
	/** False: it could not be written down, and nothing may change. */
	record(entry: ApartEntry): boolean;
	/** The last word on each project that was ever switched. */
	last(): ApartEntry[];
	/** The last word that named this folder; undefined: none did. */
	folder(device: string, folder: string): boolean | undefined;
}

const FILE = "apart.jsonl";

export function createApartList(
	dir: string,
	log?: (message: string, detail?: Record<string, unknown>) => void,
): ApartList {
	const path = join(dir, FILE);
	const code = (error: unknown) =>
		(error as NodeJS.ErrnoException).code ?? "unknown";
	let damaged = false;
	/** Every switch, the oldest first. */
	const entries = (): ApartEntry[] => {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			if (code(error) !== "ENOENT") {
				damaged = true;
				log?.("memory: the switches cannot be read", { code: code(error) });
			}
			return [];
		}
		return text.split("\n").flatMap((line) => {
			if (line === "") return [];
			try {
				return [ApartEntry.parse(JSON.parse(line))];
			} catch {
				damaged = true;
				log?.("memory: a line of the switches cannot be read");
				return [];
			}
		});
	};
	// read once at the start: what is damaged is known before anything is shared
	entries();
	const line = (entry: ApartEntry) =>
		`\n${JSON.stringify(ApartEntry.parse(entry))}\n`;
	const write = (file: string, flags: "a" | "w", text: string) => {
		const handle = openSync(file, flags, 0o600);
		try {
			writeSync(handle, text);
			fsyncSync(handle);
		} finally {
			closeSync(handle);
		}
	};
	return {
		damaged: () => damaged,
		begin() {
			const kept = entries();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const next = `${path}.next`;
			write(next, "w", kept.map(line).join(""));
			if (damaged)
				try {
					renameSync(path, `${path}.damaged`);
				} catch (error) {
					if (code(error) !== "ENOENT") throw error;
				}
			renameSync(next, path);
			damaged = false;
		},
		record(entry) {
			try {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				// a newline before too: a line a crash cut off must not swallow this one
				write(path, "a", line(entry));
				return true;
			} catch (error) {
				log?.("memory: a switch could not be written down", {
					code: code(error),
				});
				return false;
			}
		},
		last: () => [
			...new Map(entries().map((entry) => [entry.project, entry])).values(),
		],
		folder: (device, folder) =>
			entries()
				.filter((entry) =>
					entry.folders.some((f) => f.device === device && f.folder === folder),
				)
				.at(-1)?.apart,
	};
}
