import type { DockerDriver, RunOnceSpec } from "@neo/host";
import { NeoError } from "@neo/shared";
import { z } from "zod";
import { JOB_LABEL } from "../../backups/docker/restic.js";

// Runs the program that copies an app's data (`apps/server/icloud/data_copy.py`, in the image of neod's own workers) in a container: no
// network, nothing of the host but the two places, and only the rights about files. What comes back are counts and fixed words; a
// name of a file is never in it, and anything else the container says is dropped.

/** One end of a copy: a volume by Docker's name, or a folder of this server by a path neod made itself. */
export type DataEnd = { type: "volume" | "bind"; source: string };

const Line = z.discriminatedUnion("event", [
	z.object({
		event: z.literal("progress"),
		files: z.number().int().nonnegative(),
		bytes: z.number().int().nonnegative(),
	}),
	z.object({
		event: z.literal("done"),
		files: z.number().int().nonnegative(),
		bytes: z.number().int().nonnegative(),
	}),
	z.object({ event: z.literal("error"), code: z.string().max(40) }),
]);

/** What each word of the program means, for the owner. */
export const COPY_REFUSED: Record<string, string> = {
	device:
		"The data holds a device file, which neod does not copy. Remove it inside the app first",
	other_mount:
		"Something else is mounted inside the data, so it was not copied",
	too_deep: "The data has more folders inside each other than neod can copy",
	changed: "The data changed while it was copied. Try again",
	different: "The copy is not the same as the data",
	attributes:
		"The new place cannot keep all attributes of the files, so the data stays where it is",
	target_not_empty: "The new folder is not empty",
	no_space: "There is not enough room at the new place",
	read_error: "The disk could not be read or written to the end",
	read_only: "The disk can only be read now",
	filesystem: "The files could not be read or written",
};

export class CopyRefused extends NeoError {
	constructor(readonly reason: string) {
		super(
			"CONFLICT",
			COPY_REFUSED[reason] ?? "The copy stopped without an answer",
		);
	}
}

export interface CopyCount {
	files: number;
	bytes: number;
}

export interface CopierDeps {
	docker: Pick<DockerDriver, "runOnce" | "containers" | "containerAction">;
	/** The id of the workers' image; built when it is not there. */
	image: (opts: {
		onLine?: (line: string) => void;
		signal?: AbortSignal;
	}) => Promise<string>;
}

export interface CopyRun {
	/** The job the container works for; also a part of its name. */
	jobId: string;
	signal?: AbortSignal;
	onProgress?: (count: CopyCount) => void;
	log?: (line: string) => void;
}

/** Marks the containers of this program. */
export const DATA_LABEL = "dev.neo.data";
const PROGRAM = "/opt/neo_icloud/data_copy.py";
const READING = ["DAC_READ_SEARCH"] as const;
const WRITING = [
	"CHOWN",
	"DAC_OVERRIDE",
	"DAC_READ_SEARCH",
	"FOWNER",
	"FSETID",
	"SETFCAP",
] as const;

export class DataCopier {
	private runs = 0;

	constructor(private readonly deps: CopierDeps) {}

	/** How much there is: every entry, and the room it takes. */
	survey(from: DataEnd, run: CopyRun): Promise<CopyCount> {
		return this.program("survey", [], [at(from, "/from", true)], READING, run);
	}

	/** Into an empty place. The source is mounted so that it can only be read. */
	copy(from: DataEnd, to: DataEnd, run: CopyRun): Promise<CopyCount> {
		return this.program(
			"copy",
			[],
			[at(from, "/from", true), at(to, "/to", false)],
			WRITING,
			run,
		);
	}

	compare(from: DataEnd, to: DataEnd, run: CopyRun): Promise<CopyCount> {
		return this.program(
			"compare",
			[],
			[at(from, "/from", true), at(to, "/to", true)],
			READING,
			run,
		);
	}

	/** Deletes the folder `name` in `parent`. One that is gone already is no error. */
	async remove(parent: string, name: string, run: CopyRun): Promise<void> {
		if (!/^[^/\0\n\r]+$/.test(name) || name === "." || name === "..")
			throw new NeoError("INVALID", "not the name of a folder");
		await this.program(
			"remove",
			[name],
			[at({ type: "bind", source: parent }, "/parent", false)],
			WRITING,
			run,
		);
	}

	/** Ends the containers of a job that is over: one outlives the neod that started it. */
	async clear(jobId: string): Promise<void> {
		const all = await this.deps.docker.containers({ all: true });
		for (const c of all) {
			if (c.labels[DATA_LABEL] !== "1" || c.labels[JOB_LABEL] !== jobId)
				continue;
			if (c.state === "running" || c.state === "restarting")
				await this.deps.docker.containerAction(c.id, "stop");
			await this.deps.docker.containerAction(c.id, "remove").catch((error) => {
				// `--rm` was faster
				if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
					throw error;
			});
		}
	}

	private async program(
		mode: string,
		args: string[],
		mounts: RunOnceSpec["mounts"],
		rights: typeof READING | typeof WRITING,
		run: CopyRun,
	): Promise<CopyCount> {
		const image = await this.deps.image({
			...(run.log ? { onLine: run.log } : {}),
			...(run.signal ? { signal: run.signal } : {}),
		});
		run.signal?.throwIfAborted();
		this.runs += 1;
		let done: CopyCount | null = null;
		let refused: string | null = null;
		const { code } = await this.deps.docker.runOnce({
			image,
			entrypoint: "python",
			args: ["-I", "-u", PROGRAM, mode, ...args],
			mounts,
			user: "0:0",
			network: "none",
			confined: { memoryMiB: 1024, pids: 32, cpus: 2, rights },
			labels: { [DATA_LABEL]: "1", [JOB_LABEL]: run.jobId },
			name: `neo-data-${run.jobId
				.toLowerCase()
				.replace(/[^a-z0-9]/g, "")
				.slice(0, 32)}-${mode}-${this.runs}`,
			...(run.signal ? { signal: run.signal } : {}),
			onLine: (text) => {
				let value: unknown;
				try {
					value = JSON.parse(text);
				} catch {
					return;
				}
				const line = Line.safeParse(value);
				if (!line.success) return;
				if (line.data.event === "progress") run.onProgress?.(line.data);
				else if (line.data.event === "done")
					done = { files: line.data.files, bytes: line.data.bytes };
				else refused = line.data.code;
			},
		});
		run.signal?.throwIfAborted();
		if (refused !== null) throw new CopyRefused(refused);
		if (code !== 0 || done === null) throw new CopyRefused("no-answer");
		return done;
	}
}

const at = (
	end: DataEnd,
	target: string,
	readOnly: boolean,
): RunOnceSpec["mounts"][number] => ({ ...end, target, readOnly });
