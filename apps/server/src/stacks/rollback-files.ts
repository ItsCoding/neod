import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import { z } from "zod";
import { readCapped } from "../backups/takeout/result-file.js";
import { entryAt } from "./box-owner.js";
import {
	readTextOrNull,
	sha256Hex,
	writeComposeFile,
	writeFileAtomic,
} from "./compose-file.js";
import type { StackFiles } from "./files-snapshot.js";
import type { StackLayout } from "./layout.js";

// A rollback changes the stack's folder before anybody knows whether the old revision may or can run. Until its containers
// are made, the change is only borrowed: what was there is noted first, and put back when the deploy waits for the owner,
// fails or is cut off. The note is a file in the state folder, so a restart finds it. It names the containers there were
// and whether Compose was asked to make any: only then is Docker asked which there are now.
//
// The app may write in its folder, so what stands there under a name is only read when it is a plain file.

const Note = z.object({
	v: z.literal(1),
	/** The rollback's own revision: where a failure is told. */
	rev: z.number().int(),
	/** The ids of the project's containers ahead of the rollback. */
	containers: z.array(z.string()),
	/**
	 * Whether Compose may have made containers for this rollback: false until the job is about to let it, and again once
	 * Docker has said that it made none.
	 */
	up: z.boolean().default(true),
	/**
	 * `written` is the hash of the compose text the rollback writes, `before` what was in the file. `earlier`: the hashes
	 * that rollbacks wrote which could not be taken back, ahead of this one.
	 */
	compose: z
		.object({
			written: z.string(),
			before: z.string().nullable(),
			earlier: z.array(z.string()).default([]),
		})
		.optional(),
	/** The commit saved ahead of the restore, and the commit that is restored; `earlier` as above. */
	files: z
		.object({
			before: z.string(),
			after: z.string(),
			earlier: z.array(z.string()).default([]),
		})
		.optional(),
});
type Note = z.infer<typeof Note>;

const MAX_COMPOSE = 8 * 1024 * 1024;
const MAX_REASON = 200;
/** How long Docker may take to say which containers there are before the files are left for a later try. */
const DOCKER_WAIT_MS = 15_000;
/** A `docker compose run` container: somebody's command, not one of the stack's services. */
const ONE_OFF = "com.docker.compose.oneoff";
/** In every sentence about files that are not as they were. */
export const NOT_BACK = "could not be put back";
/** In the sentence about files that never will be. */
export const SAVED_GONE = "neod no longer holds what was saved";

const pathOf = (layout: StackLayout) => join(layout.neoDir, "rollback.json");

function read(layout: StackLayout): Note | null {
	const text = readTextOrNull(pathOf(layout));
	if (text === null) return null;
	try {
		return Note.parse(JSON.parse(text));
	} catch {
		return null;
	}
}

function write(layout: StackLayout, note: Note): void {
	writeFileAtomic(pathOf(layout), JSON.stringify(note), {
		mode: 0o600,
		durable: true,
	});
}

const containerIds = async (docker: DockerDriver, project: string) =>
	(await docker.containers({ project, all: true }))
		.filter((c) => c.labels?.[ONE_OFF] !== "True")
		.map((c) => c.id);

/** `asked`, or a failure once it has taken `ms`. */
async function within<T>(asked: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			asked,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("Docker does not answer")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Notes what is there, before the first change of a rollback. The function it returns adds the commits of the files, once
 * the restore knows them and before it changes one. A note that is still open (a rollback that could not be taken back)
 * keeps what was there before that one: it is what the owner had.
 */
export async function noteRollback(o: {
	layout: StackLayout;
	name: string;
	docker: DockerDriver;
	rev: number;
	/** The compose text the rollback is about to write. */
	composeText: string;
	log(line: string): void;
}): Promise<(files: { before: string; after: string }) => void> {
	const { layout } = o;
	const open = read(layout);
	const missing = entryAt(layout.composeFile) === null;
	const before = missing
		? null
		: await readCapped(layout.composeFile, MAX_COMPOSE);
	const note: Note = {
		v: 1,
		rev: o.rev,
		containers: await containerIds(o.docker, o.name),
		up: false,
		...(open?.files ? { files: open.files } : {}),
	};
	const written = sha256Hex(o.composeText);
	if (open?.compose)
		note.compose = {
			written,
			before: open.compose.before,
			earlier: [open.compose.written, ...open.compose.earlier],
		};
	else if (!open && (missing || before !== null))
		note.compose = { written, before, earlier: [] };
	if (!missing && before === null)
		o.log(
			"compose.yaml in the stack's folder is not a plain file: the rollback replaces it and cannot put it back",
		);
	write(layout, note);
	return (files) =>
		write(layout, {
			...note,
			files: open?.files
				? {
						before: open.files.before,
						after: files.after,
						earlier: [open.files.after, ...open.files.earlier],
					}
				: { ...files, earlier: [] },
		});
}

/** The rollback is about to let containers be made (`up`, or a hook that may): from here on Docker is asked. */
export function markStarting(layout: StackLayout): void {
	const note = read(layout);
	if (note && !note.up) write(layout, { ...note, up: true });
}

/** The revision of the rollback whose files are only borrowed; null when there is nothing to put back. */
export const borrowedBy = (layout: StackLayout): number | null =>
	read(layout)?.rev ?? null;

/** The commits an open note needs: retention leaves them as long as it is open. */
export function notedCommits(layout: StackLayout): string[] {
	const files = read(layout)?.files;
	return files ? [files.before, files.after, ...files.earlier] : [];
}

/** What is in the folder now stays: it is what runs. */
export function keepRollback(layout: StackLayout): void {
	rmSync(pathOf(layout), { force: true });
}

/**
 * Puts the folder back as the note says; nothing without one, and nothing when containers were made since. A file that was
 * changed since the rollback wrote it is left as it is. A failure is not thrown: the note stays for the next try, the
 * deploy or action goes on, and the answer is the sentence for the owner.
 */
export async function undoRollback(o: {
	files: StackFiles;
	id: string;
	name: string;
	layout: StackLayout;
	docker: DockerDriver;
	log(line: string): void;
	/** How long Docker may take to answer (`DOCKER_WAIT_MS`). */
	waitMs?: number | undefined;
}): Promise<string | null> {
	const { layout } = o;
	const note = read(layout);
	if (!note) return null;
	try {
		if (note.up) {
			const there = new Set(note.containers);
			const now = await within(
				containerIds(o.docker, o.name),
				o.waitMs ?? DOCKER_WAIT_MS,
			);
			if (now.some((id) => !there.has(id))) {
				keepRollback(layout);
				o.log(
					"Containers were already made by the rollback: its files stay in the stack's folder",
				);
				return null;
			}
			// it made none: what is made from here on is not the rollback's, however late the files get back
			write(layout, { ...note, up: false });
		}
		const { files } = note;
		let gone = false;
		if (files) {
			// (a repository that cannot be read throws here and is tried again; one without the commit never will have it)
			await o.files.list(o.id, "refs/neo/");
			const before = await o.files.has(o.id, files.before);
			gone = !before;
			// each takes back what still holds what that restore wrote
			for (const after of before ? [files.after, ...files.earlier] : [])
				if (await o.files.has(o.id, after))
					await o.files.undo({
						id: o.id,
						dir: layout.projectDir,
						before: files.before,
						after,
					});
				else gone = true;
		}
		if (note.compose) {
			const now = await readCapped(layout.composeFile, MAX_COMPOSE);
			const wrote = [note.compose.written, ...note.compose.earlier];
			if (now !== null && wrote.includes(sha256Hex(now))) {
				if (note.compose.before === null)
					rmSync(layout.composeFile, { force: true });
				else writeComposeFile(layout.composeFile, note.compose.before);
			}
		}
		keepRollback(layout);
		if (gone) {
			const told = `The files in the stack's folder ${NOT_BACK} as they were before the rollback r${note.rev}: ${SAVED_GONE} of them. compose.yaml is as it was.`;
			o.log(told);
			return told;
		}
		o.log("The files in the stack's folder are put back as they were");
		return null;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const told = `The files in the stack's folder ${NOT_BACK} as they were before the rollback r${note.rev} (${reason.slice(0, MAX_REASON)}). neod tries again, at the latest at the next deploy.`;
		o.log(told);
		return told;
	}
}

/** `message` and the sentence about files that were not put back, cut so that both can be read. */
export function withNotBack(
	message: string,
	notBack: string | null,
	max: number,
): string {
	if (!notBack) return message.slice(0, max);
	const tail = `; ${notBack}`.slice(0, Math.floor(max * 0.8));
	return `${message.slice(0, max - tail.length)}${tail}`;
}
