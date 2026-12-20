import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";

// The copy of neo's database that a host run takes beside the bundle of root (spec 3.5). SQLite's online backup, as the
// copy of neo's own update (`NeoUpdateService.backupDatabase`): consistent while neo writes, made under a temporary name and
// renamed when complete, mode 0600 in a 0700 folder. The newest `KEEP` copies stay.

const KEEP = 5;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;

export async function backupDatabaseCopy(
	db: Pick<Database.Database, "backup">,
	dir: string,
	runId: string,
): Promise<string> {
	if (!RUN_ID.test(runId)) throw new Error("Not a run id");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const name = `${runId}.db`;
	const final = join(dir, name);
	const partial = join(dir, `.${name}.partial`);
	await rm(partial, { force: true });
	try {
		await db.backup(partial);
		await chmod(partial, 0o600);
		await rename(partial, final);
	} catch (error) {
		await rm(partial, { force: true });
		throw error;
	}
	// The copy just made always stays; of the others the newest fill the remaining places.
	const dated: { name: string; at: number }[] = [];
	for (const other of await readdir(dir)) {
		if (other === name || other.startsWith(".") || !other.endsWith(".db"))
			continue;
		const info = await stat(join(dir, other)).catch(() => null);
		if (info?.isFile()) dated.push({ name: other, at: info.mtimeMs });
	}
	dated.sort((a, b) => b.at - a.at);
	for (const old of dated.slice(KEEP - 1))
		await rm(join(dir, old.name), { force: true });
	return final;
}
