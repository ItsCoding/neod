import { readdirSync } from "node:fs";
import { join } from "node:path";
import type {
	ComposeModel,
	ContainerRecord,
	DockerDriver,
	VolumeRecord,
} from "@neo/host";
import { z } from "zod";
import { readTextOrNull, writeFileAtomic } from "./compose-file.js";
import type { StackLayout } from "./layout.js";

// Which volumes on another box an app made itself (I5): "Remove volumes" takes only those, and nothing on a box is backed
// up. Neither a volume's name nor Compose's project label says it: a name is free again after a delete, and anyone can run
// a project of that name by hand. So every `up` of an app writes down, in its state folder, the volumes that were not there
// before it, each with the time Docker says it was made.

const FILE = "volumes.json";
const LABEL = "dev.neo.stack";
const PROJECT = "com.docker.compose.project";
/** A volume made without a name, as Docker names it. */
const UNNAMED = /^[a-f0-9]{64}$/;
/** The words of the job about what stayed; the whole list is in its log. */
const NOTE_MAX = 450;

const Entry = z.object({ createdAt: z.number().nullable() });
/** By volume name. `null`: the last `up` was going to make it, and it was cut before anybody saw whether it did. */
const Stored = z.record(z.string(), Entry.nullable());
type Made = Map<string, z.infer<typeof Entry> | null>;

interface Stack {
	id: string;
	name: string;
}

function jsonOrNull(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function readMade(layout: StackLayout): Made {
	const parsed = Stored.safeParse(
		jsonOrNull(readTextOrNull(join(layout.neoDir, FILE)) ?? ""),
	);
	// no record, or none that can be read: nothing is the app's, so nothing goes
	return new Map(parsed.success ? Object.entries(parsed.data) : []);
}

const writeMade = (layout: StackLayout, made: Made): void =>
	writeFileAtomic(
		join(layout.neoDir, FILE),
		JSON.stringify(Object.fromEntries(made)),
		{ mode: 0o600, durable: true },
	);

/** The volumes a model names, by the name Docker knows them by. */
function declared(
	model: Pick<ComposeModel, "name" | "volumes">,
	project: string,
): Map<string, { external: boolean }> {
	const out = new Map<string, { external: boolean }>();
	for (const [key, raw] of Object.entries(model.volumes ?? {})) {
		const def = (raw ?? {}) as { name?: unknown; external?: unknown };
		const external = Boolean(def.external);
		const name =
			typeof def.name === "string" && def.name
				? def.name
				: external
					? key
					: `${project}_${key}`;
		out.set(name, { external });
	}
	return out;
}

/** Volume name to the name of a container that mounts it. */
function mounted(containers: ContainerRecord[]): Map<string, string> {
	const out = new Map<string, string>();
	for (const c of containers)
		for (const m of c.mounts ?? [])
			if (m.type === "volume" && m.volume) out.set(m.volume, c.name);
	return out;
}

const byName = (volumes: VolumeRecord[]) =>
	new Map(volumes.map((v) => [v.name, v]));

/**
 * What an `up` that was cut left open: the volume was not there before it, Compose of this project made it, and a container
 * of this app has it.
 */
function claimPending(
	made: Made,
	volumes: Map<string, VolumeRecord>,
	containers: ContainerRecord[],
	stack: Stack,
): void {
	const mine = mounted(containers.filter((c) => c.labels[LABEL] === stack.id));
	for (const [name, entry] of made) {
		const volume = volumes.get(name);
		if (entry === null && volume?.labels[PROJECT] === stack.name)
			if (mine.has(name)) made.set(name, { createdAt: volume.createdAt });
	}
}

/** The box's Docker for a unit of this app: every `up` writes down what it made. */
export function recordingVolumes(
	docker: DockerDriver,
	layout: StackLayout,
	stack: Stack,
	log: (line: string) => void,
): DockerDriver {
	const up: DockerDriver["compose"]["up"] = async (project, opts) => {
		const { model } = await docker.compose.config(project, {
			interpolate: true,
		});
		const there = byName(await docker.volumes());
		const made = readMade(layout);
		claimPending(made, there, await docker.containers({ all: true }), stack);
		// what an earlier `up` left open and no container of this app has: a volume of that name, now or later, may be anybody's
		for (const [name, entry] of made) if (entry === null) made.delete(name);
		const absent = [...declared(model, stack.name)]
			.filter(([name, v]) => !v.external && !there.has(name))
			.map(([name]) => name);
		for (const name of absent) made.set(name, null);
		// before the `up`: a unit that dies in it has said what it was about to make
		writeMade(layout, made);
		try {
			return await docker.compose.up(project, opts);
		} finally {
			try {
				const now = byName(await docker.volumes());
				for (const name of absent) {
					const volume = now.get(name);
					// Compose labels what it makes; without that, or not there at all, this `up` did not make it
					if (volume?.labels[PROJECT] === stack.name)
						made.set(name, { createdAt: volume.createdAt });
					else made.delete(name);
				}
				// A volume without a name has neither: it is the app's only when it was not there before this `up` and a container
				// of the app has it now. One the app took by its name or with `volumes_from` was there before.
				const mine = mounted(
					(await docker.containers({ all: true })).filter(
						(c) => c.labels[LABEL] === stack.id,
					),
				);
				for (const name of mine.keys()) {
					const volume = now.get(name);
					if (volume && UNNAMED.test(name) && !there.has(name))
						made.set(name, { createdAt: volume.createdAt });
				}
				writeMade(layout, made);
			} catch (error) {
				// the `up` has its own word; a volume that is not written down stays at a delete
				log(
					`What volumes this made could not be written down: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	};
	return { ...docker, compose: { ...docker.compose, up } };
}

/**
 * For a delete, before anything is taken down: what only the containers tell. A volume a cut `up` left open is the app's
 * when one of them has it; written down, a delete that is cut off still knows it.
 */
export async function noteMounted(
	docker: DockerDriver,
	layout: StackLayout,
	stack: Stack,
): Promise<void> {
	const made = readMade(layout);
	claimPending(
		made,
		byName(await docker.volumes()),
		await docker.containers({ all: true }),
		stack,
	);
	writeMade(layout, made);
}

/**
 * The volumes the models neod keeps in an app's state folder name: read as files, so that a busy Docker changes nothing.
 * `whole` is false when one of them cannot be read, or none is there.
 */
function keptNames(dir: string, project: string) {
	const names = new Map<string, { external: boolean }>();
	const texts = ["frozen.json", "frozen.next.json"]
		.map((file) => readTextOrNull(join(dir, file)))
		.filter((text) => text !== null);
	let whole = texts.length > 0;
	for (const text of texts) {
		const model = jsonOrNull(text);
		if (!model || typeof model !== "object") {
			whole = false;
			continue;
		}
		const { name, volumes } = model as ComposeModel;
		for (const [volume, v] of declared({ volumes }, name ?? project))
			names.set(volume, v);
	}
	return { names, whole };
}

/** The volumes the models of the other apps on this box name. */
function namedByOthers(state: string, stackId: string): Set<string> {
	return new Set(
		readdirSync(state)
			.filter((id) => id !== stackId)
			.flatMap((id) => [...keptNames(join(state, id), id).names.keys()]),
	);
}

export interface OwnVolumes {
	docker: DockerDriver;
	layout: StackLayout;
	/** The box's state folder, with a folder per app. */
	state: string;
	stack: Stack;
	log(line: string): void;
}

/**
 * Removes exactly the volumes this app made: a named one while its compose file still names it, an unnamed one also when the
 * app uses it no more. Every other one that could be taken for the app's stays, with the reason; the answer is what the
 * owner is told, or null when nothing stayed.
 */
export async function removeOwnVolumes(o: OwnVolumes): Promise<string | null> {
	const { docker, layout, stack, log } = o;
	const { names, whole } = keptNames(layout.neoDir, stack.name);
	const made = readMade(layout);
	const others = namedByOthers(o.state, stack.id);
	// the app's own containers are gone: whoever mounts a volume now is somebody else
	const users = mounted(await docker.containers({ all: true }));
	const stayed: string[] = [];
	for (const volume of await docker.volumes()) {
		const { name } = volume;
		const entry = made.get(name);
		const named = names.get(name);
		// nothing says it is this app's: it is not spoken of
		if (!made.has(name) && !named && volume.labels[PROJECT] !== stack.name)
			continue;
		const user = users.get(name);
		const why = user
			? `the container ${user} uses it`
			: named?.external
				? "the compose file calls it external"
				: others.has(name)
					? "another app on this computer names it too"
					: entry === undefined
						? "neod has no record that this app made it"
						: entry === null
							? "a deploy that was cut off may have made it"
							: entry.createdAt !== volume.createdAt
								? "it was made again since this app made it"
								: named || UNNAMED.test(name)
									? null
									: whole
										? "the compose file no longer names it"
										: "neod cannot read its copy of the compose file";
		if (why) {
			log(`the volume ${name} stays: ${why}`);
			stayed.push(`${name} (${why})`);
			continue;
		}
		log(`removing the volume ${name}`);
		try {
			await docker.removeVolume(name);
		} catch (error) {
			throw new Error(
				`The volume ${name} could not be removed (${error instanceof Error ? error.message : String(error)}). Delete the app without removing its volumes to keep it`,
			);
		}
	}
	return stayed.length === 0 ? null : noteOf(stayed);
}

function noteOf(stayed: string[]): string {
	let note = "Volumes that stayed";
	for (const [i, entry] of stayed.entries()) {
		const next = `${note}${i === 0 ? ": " : "; "}${entry}`;
		if (next.length > NOTE_MAX)
			return `${note}${i === 0 ? ": " : "; and "}${stayed.length - i} more, see the job's log`;
		note = next;
	}
	return note;
}
