import {
	FILE_PLACE_INFO_MAX,
	type FileExtractInput,
	type FilePlaceInfo,
	type FileSaveInput,
	isFilesBusy,
} from "@neo/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { stampOf } from "./machines/stamp";
import { heardOf, isRefusal, noteAnswered, noteRefusal } from "./server-heard";
import { nameOf, scopeOf, useFilesTarget, whereOf } from "./target";
import { sendUpload } from "./upload";

/**
 * How long one `placeInfo` call may take before a change asks without its answer (dialogs.tsx, outside.ts): the server
 * gives a share that is just waking up 5 s.
 */
const QUESTION_MS = 10_000;
/** The most path text of one call: the server takes a body of 1 MiB. */
const QUESTION_BYTES = 512 * 1024;

/** `paths` in pieces that one call each takes, in order. */
function pieces(paths: readonly string[]): string[][] {
	const out: string[][] = [];
	const encoder = new TextEncoder();
	let bytes = 0;
	for (const path of paths) {
		const size = encoder.encode(JSON.stringify(path)).length + 1;
		const last = out.at(-1);
		if (
			!last ||
			last.length >= FILE_PLACE_INFO_MAX ||
			bytes + size > QUESTION_BYTES
		) {
			out.push([path]);
			bytes = size;
		} else {
			last.push(path);
			bytes += size;
		}
	}
	return out;
}

/** `answer`, or a failure when it takes too long. */
function inTime<T>(answer: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		answer,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("No answer in time")), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/** How often a listing refused as "busy" is asked again, and how far apart. */
const BUSY_TRIES = 10;
const BUSY_WAIT_MS = 500;

/** The first contact with one account of a machine or a saved server. */
interface Door {
	/** It has answered a home folder or a listing: from here on nothing waits. */
	answered: boolean;
	/** The one that is asking; fails when the place refused it. */
	first?: Promise<void> | undefined;
}

// one for each query client, like what was heard of a place
const doors = new WeakMap<QueryClient, Map<string, Door>>();

function doorOf(client: QueryClient, key: string): Door {
	let places = doors.get(client);
	if (!places) {
		places = new Map();
		doors.set(client, places);
	}
	let door = places.get(key);
	if (!door) {
		door = { answered: false };
		places.set(key, door);
	}
	return door;
}

/**
 * neod's sentences for a call that failed by itself, not at the sign-in or the connection: what it asked for did not answer
 * in time, or what came back could not be read.
 */
const OWN_FAILURE =
	/did not answer in time|sent an answer neod does not accept|answer is (garbled|too complex)|sent more data than it should have/;

/**
 * Until the place has answered one call of this account, the home folder and the listings are asked one at a time, and a
 * failed sign-in or connection of the first is the answer of those that wait: an account it does not take is one failed ssh
 * sign-in, not one for each call that would have been on its way (files opened at a folder, or another account seen when the
 * tab comes back). After any other failure the next one asks for itself.
 */
async function oneFirst<T>(door: Door, call: () => Promise<T>): Promise<T> {
	while (!door.answered && door.first) await door.first;
	const answer = call();
	if (!door.answered) {
		door.first = answer.then(
			() => {
				door.answered = true;
				door.first = undefined;
			},
			(error) => {
				door.first = undefined;
				if (isRefusal(error) && !OWN_FAILURE.test(error.message)) throw error;
			},
		);
		// nobody may be waiting; the caller has the answer itself
		door.first.catch(() => {});
	}
	return answer;
}

export const homeKey = ["files", "home"] as const;
export const listKey = (path: string) => ["files", "list", path] as const;

/**
 * The calls of the file browser. Each one runs again after a sign-in when the server asks for one
 * (the confirm dialog opens), like creating a terminal session does. For a machine or a saved server they carry what names
 * it (`whereOf`), and their cache keys are its own (`scopeOf`). What a saved server answers is noted (`server-heard`).
 */
export function useFilesApi() {
	const confirm = useRetryAfterConfirm();
	const target = useFilesTarget();
	const queryClient = useQueryClient();
	// The way to a place can change while something runs (the terminal session ends): every call takes the way of now, also
	// one made by a folder upload or a batch that started before.
	const way = useRef(whereOf(target));
	way.current = whereOf(target);
	return useMemo(() => {
		/** A cache key of this place: `["files", "list", path]` for the host, its scope in between for any other. */
		const key = (...parts: string[]) => ["files", ...scopeOf(target), ...parts];
		// A saved server's address or account (a machine's account) can change under the same id: its home and listings are kept
		// per account. The text open in the editor keeps its key (it stays on screen, and its save compares the file before it
		// writes).
		const account = target ? [target.account] : [];
		const id =
			target?.kind === "server"
				? target.serverId
				: target?.kind === "machine"
					? target.machineId
					: undefined;
		const heard = id === undefined ? undefined : heardOf(queryClient, id);
		const door =
			id === undefined
				? undefined
				: doorOf(queryClient, `${id}\n${target?.account}`);
		const alone = <T>(call: () => Promise<T>) =>
			door ? oneFirst(door, call) : call();
		const noting = <T>(answer: Promise<T>): Promise<T> =>
			heard
				? answer.then(
						(value) => {
							noteAnswered(heard);
							return value;
						},
						(error) => {
							noteRefusal(
								heard,
								error,
								target?.kind === "machine"
									? stampOf(queryClient, target.machineId)
									: undefined,
							);
							throw error;
						},
					)
				: answer;
		const retry = <T>(call: () => Promise<T>) => noting(confirm(call));
		// A machine and a server take four small calls at once and refuse the rest, so a tree with more folders unfolded
		// than that asks again: a refused one never reached the place. Not once the place itself has refused, which every
		// further call would pay with a failed sign-in.
		const unlessBusy = async <T>(call: () => Promise<T>): Promise<T> => {
			for (let tries = 0; ; tries++) {
				try {
					return await retry(call);
				} catch (error) {
					if (tries >= BUSY_TRIES || !isFilesBusy((error as Error).message))
						throw error;
					await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
					if (heard?.down) throw error;
				}
			}
		};
		return {
			home: async () => {
				// the folder on screen, asked in the same moment, goes first
				if (door) await undefined;
				return alone(() =>
					retry(() =>
						target
							? trpcClient.files.home.query(way.current)
							: trpcClient.files.home.query(),
					),
				);
			},
			list: (path: string) =>
				alone(() =>
					unlessBusy(() =>
						trpcClient.files.list.query({ path, ...way.current }),
					),
				),
			stat: (path: string) =>
				retry(() => trpcClient.files.stat.query({ path, ...way.current })),
			read: (path: string) =>
				retry(() => trpcClient.files.read.query({ path, ...way.current })),
			/** `stat` with the owner and group. */
			info: (path: string) =>
				retry(() => trpcClient.files.info.query({ path, ...way.current })),
			/** Who uses these paths of this server, machine disks included (this server's files only). */
			placeInfo: async (paths: readonly string[]): Promise<FilePlaceInfo> => {
				const all: FilePlaceInfo = { items: [], users: [], unchecked: false };
				// one after the other: each takes processes on the server
				for (const piece of pieces(paths)) {
					const info = await retry(() =>
						inTime(
							trpcClient.files.placeInfo.mutate(
								{ paths: piece },
								// alone: batched calls would share one body
								{ context: { skipBatch: true } },
							),
							QUESTION_MS,
						),
					);
					for (const item of info.items) all.items.push(item);
					for (const user of info.users) all.users.push(user);
					all.unchecked ||= info.unchecked;
				}
				return all;
			},
			/** The size of a folder. */
			count: (path: string) =>
				retry(() => trpcClient.files.count.query({ path, ...way.current })),
			save: (input: FileSaveInput) =>
				retry(() => trpcClient.files.save.mutate({ ...input, ...way.current })),
			create: (path: string, kind: "file" | "dir") =>
				retry(() =>
					trpcClient.files.create.mutate({ path, kind, ...way.current }),
				),
			rename: (from: string, to: string) =>
				retry(() =>
					trpcClient.files.rename.mutate({ from, to, ...way.current }),
				),
			/** A copy of a file or folder to a new name; nothing is replaced. */
			copy: (from: string, to: string) =>
				retry(() => trpcClient.files.copy.mutate({ from, to, ...way.current })),
			/** Gets a zip of entries of a folder ready; the answer has the ticket to open `archiveUrl` with. */
			archivePrepare: (dir: string, names: string[]) =>
				retry(() =>
					trpcClient.files.archivePrepare.mutate({
						dir,
						names,
						...way.current,
					}),
				),
			remove: (path: string, recursive: boolean) =>
				retry(() =>
					trpcClient.files.remove.mutate({ path, recursive, ...way.current }),
				),
			/** Unpacks a `.zip` of the host (`onConflict: "ask"` writes nothing and lists the names that already exist). */
			extract: (input: Omit<FileExtractInput, "session" | "device">) =>
				retry(() =>
					trpcClient.files.extract.mutate({ ...input, ...way.current }),
				),
			/** One file of an upload, to the folder and by the way of now. */
			upload: (input: Omit<Parameters<typeof sendUpload>[0], "where">) =>
				noting(sendUpload({ ...input, where: way.current })),
			/** The latest thing heard of the machine or saved server is a refusal: nothing is asked of it unless the person asks. */
			down: () => heard?.down === true,
			/** How often it has refused so far: work notes it when it is queued. Always 0 on this server. */
			refusals: () => heard?.refusals ?? 0,
			/** What it said, when it has refused since `refusals()` answered `count`; else undefined. */
			refusedSince: (count: number) =>
				heard && heard.refusals > count ? heard.message : undefined,
			/** Whether this failure is the place refusing (not neod being busy, not a fault of the one file). */
			refused: (error: unknown) => heard !== undefined && isRefusal(error),
			key,
			/** The query key of the home answer / of a folder's listing. */
			homeKey: key("home", ...account),
			listKey: (path: string) => key("list", ...account, path),
			/** What the owner calls the saved server these are on; undefined elsewhere. */
			serverName: target?.kind === "server" ? target.name : undefined,
			/** What the owner calls the computer the files are on; undefined for this server. */
			placeName: nameOf(target),
			/** The fields a download or upload request adds for a machine or a server. */
			get where() {
				return way.current;
			},
			retry: confirm,
		};
	}, [confirm, target, queryClient]);
}

export type FilesApi = ReturnType<typeof useFilesApi>;
