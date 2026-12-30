import type { ContainerRecord } from "@neo/host";
import {
	formatSize,
	NeoError,
	StackDataId,
	StackDataPlace,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { messageOf } from "../../message-of.js";
import type { CopyCount, CopyRun } from "../../stacks/data/copier.js";
import { lookAtFolder, pieceName } from "../../stacks/data/items.js";
import {
	type DataMoveNote,
	type DataMoves,
	dataEnd,
	hasMounted,
	type MoveItem,
	type Situation,
} from "../../stacks/data/move.js";
import { newPlace } from "../../stacks/data/placing.js";
import { makeVolume, volumeKey } from "../../stacks/data/volumes.js";
import { defineJob, type JobContext } from "../service.js";

// `stack.data-move`: the data of an app to another place of this server. The app is stopped; its data is copied and compared; only then
// does neod's override name the new place. The old copy is left as it is in every case. Before each step that a cut would leave half
// done a note is written; `DataMoves.settle` ends a move that failed or was cut, here and after a restart alike.

export const StackDataMoveParams = z.object({
	stack: StackName,
	stackId: StackId,
	to: StackDataPlace,
	/** What the owner calls that place, for the words of the steps. */
	toName: z.string().max(100),
	/** The app's place changes too: what it gets later goes there. */
	all: z.boolean(),
	items: z.array(StackDataId).min(1).max(500),
	/** The owner said that a running app may be stopped for this. */
	stop: z.boolean(),
	/** It ran when the move was asked for: only then are there steps to stop and to start it. */
	running: z.boolean(),
	/** How the app was then (`Situation.print`): a move that waited does not go on with another one. */
	print: z.string().regex(/^[0-9a-f]{64}$/),
});
export type StackDataMoveParams = z.infer<typeof StackDataMoveParams>;

const PROGRESS_MS = 500;

const labels = (p: StackDataMoveParams) => [
	"Look at the data",
	...(p.running ? ["Stop the app"] : []),
	`Copy the data to ${p.toName}`,
	"Check the copy",
	"Switch over",
	...(p.running ? ["Start the app"] : []),
];

export function createStackDataMoveJob(getMoves: () => DataMoves) {
	return defineJob({
		kind: "stack.data-move",
		params: StackDataMoveParams,
		inProcess: true,
		steps: labels,
		target: (p) => p.stack,
		run: async (ctx) => {
			const moves = getMoves();
			moves.working.add(ctx.id);
			try {
				return await moveData(ctx, moves);
			} finally {
				moves.working.delete(ctx.id);
			}
		},
	});
}

async function moveData(
	ctx: JobContext<StackDataMoveParams>,
	moves: DataMoves,
): Promise<Record<string, unknown>> {
	const p = ctx.params;
	const { deps } = moves;
	const log = (line: string) => ctx.log(line);
	let current = 0;
	const step = (index: number) => {
		if (index > current) ctx.step(current, "done");
		current = index;
		ctx.step(index, "running");
	};
	const copyStep = p.running ? 2 : 1;
	let note: DataMoveNote | null = null;
	const keep = (change: Partial<DataMoveNote>): DataMoveNote => {
		if (!note) throw new NeoError("INTERNAL", "no note of the move");
		note = { ...note, ...change };
		moves.notes.put(note);
		return note;
	};
	let startFailed = false;
	try {
		// ---- look ----
		step(0);
		const at = lookAgain(moves, p);
		const row = at.row;
		const pieces = at.pieces.filter((x) => p.items.includes(x.piece.id));
		if (
			pieces.length !== p.items.length ||
			pieces.some((x) => x.at.place === p.to)
		)
			throw changed(p.stack);
		const ends = pieces.map((x) => x.at);
		await moves.ready([moves.here(p.to), ...ends]);
		await moves.refuseShared(row, ends);
		const before = await moves.containers(p.stack);
		moves.refuseAsleep(row, before);
		const ran = before.filter(
			(c) => c.state === "running" || c.state === "restarting",
		);
		if (ran.length > 0 && !p.stop)
			throw new NeoError(
				"CONFLICT",
				`${p.stack} was started meanwhile. Stop it, or let neod stop it for this`,
			);
		await moves.refuseMounts(named(pieces));
		const present = await sourcesThere(moves, pieces);
		const sizes = await survey(ctx, moves, present);
		const items = pieces.map(
			(x): MoveItem => ({
				id: x.piece.id,
				kind: x.piece.kind,
				key: x.piece.key,
				from: x.at,
				to: null,
				bytes: sizes.get(x.piece.id)?.bytes ?? 0,
				there: sizes.has(x.piece.id),
				whole: false,
				born: null,
				services: [...new Set(x.piece.uses.map((u) => u.service))],
			}),
		);
		const total = items.reduce((sum, i) => sum + i.bytes, 0);
		const full = await moves.room(p.to, total);
		if (full) throw new NeoError("CONFLICT", full);
		ctx.signal.throwIfAborted();

		// ---- off ----
		// before the app is asked to stop: a cut from here on starts it again
		note = {
			jobId: ctx.id,
			stackId: row.id as DataMoveNote["stackId"],
			stack: p.stack,
			to: p.to,
			toDisk: moves.store.diskAt(p.to),
			all: p.all,
			start: ran.length > 0,
			ran: false,
			fresh: [],
			switched: false,
			seen: [],
			rest: null,
			unsure: false,
			chosen: false,
			before: ran.map((c) => ({
				service: c.service ?? "",
				well:
					c.state === "running" &&
					c.health !== "unhealthy" &&
					c.health !== "starting",
			})),
			phase: "copy",
			items,
			override: null,
			since: deps.clock(),
		};
		moves.notes.put(note);
		if (ran.length > 0) {
			if (p.running) step(1);
			ctx.progress(null, `Stopping ${p.stack}`);
			await moves.stop(row, log);
		}
		const off = await assertOff(moves, p.stack);
		keep({ rest: off });
		ctx.signal.throwIfAborted();

		// ---- copy ----
		step(copyStep);
		// asked again: a share may have been mounted since, and the copy would not see it
		await moves.refuseMounts(named(pieces));
		const volumes = new Set((await deps.docker.volumes()).map((v) => v.name));
		const tell = teller(ctx, "Copying", total);
		let copied = 0;
		for (const { piece, at: from } of pieces) {
			const put = (to: MoveItem["to"]) =>
				keep({
					items: (note as DataMoveNote).items.map((i) =>
						i.id === piece.id ? { ...i, to } : i,
					),
				});
			const to = await newPlace(
				{ store: moves.store, helper: deps.helper },
				p.stack,
				piece.id,
				p.to,
				volumes,
				// a volume's name was free just now; whether a folder there is this move's own is known only when the helper has made it
				(chosen) => put({ ...chosen, made: chosen.path === null }),
			);
			volumes.add(to.volume);
			put({ ...to, made: true });
			// Compose does not make it in every case, and Docker would make an empty one
			await makeVolume(deps.docker, {
				name: to.volume,
				path: to.path,
				project: p.stack,
				key: volumeKey(piece),
			});
			if (!present.some((x) => x.piece.id === piece.id)) {
				ctx.log(`${pieceName(piece)}: nothing there yet`);
				continue;
			}
			const done = copied;
			const count = await deps.copier.copy(dataEnd(from), dataEnd(to), {
				...running(ctx),
				onProgress: (c) => tell(done + c.bytes),
			});
			copied += sizes.get(piece.id)?.bytes ?? 0;
			ctx.log(
				`${pieceName(piece)}: ${count.files} entries, ${formatSize(count.bytes)}`,
			);
		}

		// ---- check ----
		step(copyStep + 1);
		const check = teller(ctx, "Checking", total);
		let checked = 0;
		for (const { piece, at: from } of present) {
			const to = note.items.find((i) => i.id === piece.id)?.to;
			if (!to) throw changed(p.stack);
			const done = checked;
			await deps.copier.compare(dataEnd(from), dataEnd(to), {
				...running(ctx),
				onProgress: (c) => check(done + c.bytes),
			});
			checked += sizes.get(piece.id)?.bytes ?? 0;
			// whole from here on: neod does not delete it by itself any more
			const born =
				to.path === null
					? ((await deps.docker.volumes()).find((v) => v.name === to.volume)
							?.createdAt ?? null)
					: null;
			keep({
				items: note.items.map((i) =>
					i.id === piece.id ? { ...i, whole: true, born } : i,
				),
			});
		}
		const last = lookAgain(moves, p);
		if (same(await assertOff(moves, p.stack)) !== same(off))
			throw new NeoError(
				"CONFLICT",
				`${p.stack} was started or changed while its data was copied, so the copy may be behind and was not used. Try again`,
			);
		await moves.refuseShared(row, ends);
		await moves.refuseMounts(named(pieces));
		await moves.ready([{ place: note.to, disk: note.toDisk }]);
		ctx.signal.throwIfAborted();

		// ---- switch ----
		step(copyStep + 2);
		ctx.uncancellable?.("The app is being switched to its new place now");
		ctx.progress(null, "Switching over");
		const next = moves.newOverride(last, note);
		moves.keepOverride(last.layout);
		keep({ phase: "switch", switched: true, override: next.sha256 });
		moves.writeOverride(last.layout, next);
		if (before.length > 0) {
			// until this is looked at a cut leaves open whether the app wrote to its old place in between
			keep({ unsure: true });
			const old = (c: ContainerRecord) =>
				ends.some((end) => hasMounted(c, end));
			const { how, error } = await moves.replace(row, log, old, off);
			if (how === "ran") {
				const now = await moves.containers(p.stack);
				keep({ phase: "back", unsure: false, seen: rest(now) });
				throw new NeoError(
					"CONFLICT",
					`${p.stack} was started while it was switched to its new place, so the copy may be behind and was not used. Try again`,
				);
			}
			if (how === "same") keep({ unsure: false });
			if (error) throw error;
			// an app that still had its old place would write on there while neod calls that the old copy
			await moves.assertNew(note);
			if (how === "unsure") {
				const again = teller(
					ctx,
					`${p.stack} stays off. Checking again`,
					total,
				);
				ctx.progress(
					null,
					`Checking both copies once more, for ${p.stack} may have been started for a moment. It stays off until that is done`,
				);
				const result = await moves.compareAgain(note, {
					...running(ctx),
					onProgress: (c) => again(c.bytes),
				});
				if (result.why) log(result.why);
				if (result.how === "same") keep({ unsure: false });
				else if (result.how !== "open") {
					const now = await moves.containers(p.stack);
					keep({ phase: "back", unsure: false, seen: rest(now) });
					throw new NeoError(
						"CONFLICT",
						result.how === "different"
							? `${p.stack} wrote to its old place while it was switched, so the copy is behind and was not used. Try again`
							: `neod could not check the copy once more after the switch (${result.why}), so it was not used. Try again`,
					);
				}
			}
		}

		// ---- start ----
		if (note.start) {
			if (p.running) step(copyStep + 3);
			ctx.progress(null, `Starting ${p.stack}`);
			note = moves.starting(note, await moves.containers(p.stack));
			if (!(await moves.startUp(row, note, log))) {
				startFailed = true;
				throw new NeoError(
					"CONFLICT",
					`${p.stack} did not come up on its new place. Nothing was written there, so it goes back to the old one`,
				);
			}
		}
		await moves.assertNew(note);
		moves.finish(row, note);
		ctx.step(current, "done");
	} catch (error) {
		ctx.step(current, "failed");
		ctx.progress(null, "Undoing what was done");
		const end = await undo(ctx, moves, ctx.id, startFailed);
		if (end !== "moved") {
			const left = note ? moves.leftText(note) : "";
			if (left === "" || ctx.signal.aborted) throw error;
			throw error instanceof NeoError
				? new NeoError(error.code, `${error.message}${left}`)
				: new Error(`${messageOf(error)}${left}`, { cause: error });
		}
		ctx.step(current, "done");
		if (startFailed) {
			deps.stacks.touch(p.stack);
			throw new NeoError(
				"CONFLICT",
				`The data of ${p.stack} was moved, but the app did not come up as before. It stays on its new place, which may hold what it wrote last. Look at its logs; the old copy is still there`,
			);
		}
		// the app is on its new place and well: what failed came after that
		ctx.log(messageOf(error));
	}
	deps.stacks.touch(p.stack);
	const left =
		note && moves.leftInDoubt(note)
			? `Done, but neod could not check the copy once more: the one on the old place may be the newer one, and there is no way back to it in neod. Look at ${p.stack} before you delete it`
			: "Done. The old copy stays until you delete it";
	ctx.progress(
		100,
		note?.start
			? left
			: `${left}. ${p.stack} was off and stays off, so neod does not know yet whether it runs from its new place`,
	);
	return { stack: p.stack, to: p.to, items: p.items.length };
}

const changed = (stack: string) =>
	new NeoError(
		"CONFLICT",
		`${stack} was changed while the move waited or worked, so its data was not moved. Look at it and try again`,
	);

/** The app is still the one the move was asked for: its files, its revision, its draft and its places. */
function lookAgain(moves: DataMoves, p: StackDataMoveParams): Situation {
	const row = moves.deps.stacks.store.byId(p.stackId);
	const at = row && row.name === p.stack ? moves.situation(row) : null;
	if (!at || at.print !== p.print) throw changed(p.stack);
	return at;
}

/** Nothing of the app runs. Answers with which containers there are and when each last ran: that stays the same until the switch. */
async function assertOff(
	moves: DataMoves,
	stack: string,
): Promise<DataMoveNote["seen"]> {
	const all = await moves.containers(stack);
	const on = all.find(
		(c) => c.state !== "exited" && c.state !== "created" && c.state !== "dead",
	);
	if (on)
		throw new NeoError(
			"CONFLICT",
			`${on.name} runs again although the app was stopped, so its data was not moved`,
		);
	return rest(all);
}

const rest = (all: readonly ContainerRecord[]): DataMoveNote["seen"] =>
	all.map(({ id, startedAt }) => ({ id, startedAt }));
const same = (all: DataMoveNote["seen"]): string =>
	JSON.stringify(all.map((c) => [c.id, c.startedAt]).sort());

type Pieces = Situation["pieces"];

const named = (pieces: Pieces) =>
	pieces.map(({ piece, at }) => ({ name: pieceName(piece), end: at }));

/** The pieces that exist: Docker would make a volume that is not there, and neod must not take that for the app's data. */
async function sourcesThere(moves: DataMoves, pieces: Pieces): Promise<Pieces> {
	const volumes = new Set(
		(await moves.deps.docker.volumes()).map((v) => v.name),
	);
	return pieces.filter(({ piece, at, row }) => {
		if (at.path === null) return volumes.has(at.volume ?? "");
		// a folder on a data disk was made by neod; one in the stack's folder may not be there yet
		if (row?.volume != null) return true;
		const look = lookAtFolder(piece.source ?? "");
		if (look !== "folder" && look !== "missing")
			throw new NeoError(
				"CONFLICT",
				`neod could not look into ${pieceName(piece)}, so nothing was moved`,
			);
		return look === "folder";
	});
}

const running = (ctx: JobContext<StackDataMoveParams>): CopyRun => ({
	jobId: ctx.id,
	signal: ctx.signal,
	log: (line) => ctx.log(line),
});

async function survey(
	ctx: JobContext<StackDataMoveParams>,
	moves: DataMoves,
	pieces: Pieces,
): Promise<Map<string, CopyCount>> {
	const sizes = new Map<string, CopyCount>();
	for (const { piece, at } of pieces) {
		ctx.progress(null, `Counting ${pieceName(piece)}`);
		sizes.set(
			piece.id,
			await moves.deps.copier.survey(dataEnd(at), running(ctx)),
		);
	}
	return sizes;
}

/** Ends a move that failed. What cannot be put right now is said, and tried again by the server. */
async function undo(
	ctx: JobContext<StackDataMoveParams>,
	moves: DataMoves,
	jobId: string,
	startFailed: boolean,
): Promise<"moved" | "undone" | "later"> {
	const note = moves.notes.list().find((n) => n.jobId === jobId);
	// nothing was written down: nothing was done
	if (!note) return "undone";
	try {
		return await moves.settle(note, {
			own: true,
			startFailed,
			log: (line) => ctx.log(line),
			signal: ctx.signal,
		});
	} catch (error) {
		ctx.log(
			`could not undo everything yet, neod tries again: ${messageOf(error)}`,
		);
		return "later";
	}
}

/** Tells how far the bytes are, not more than twice a second. */
function teller(
	ctx: JobContext<StackDataMoveParams>,
	what: string,
	total: number,
) {
	let told = 0;
	return (done: number) => {
		const t = Date.now();
		if (t - told < PROGRESS_MS) return;
		told = t;
		ctx.progress(
			total > 0 ? Math.min(100, (100 * done) / total) : null,
			`${what}: ${formatSize(Math.min(done, total))} of ${formatSize(total)}`,
		);
	};
}
