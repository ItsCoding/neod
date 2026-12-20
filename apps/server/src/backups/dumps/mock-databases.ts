import type { ContainerRecord, ExecStreamSpec } from "@neo/host";
import { NeoError } from "@neo/shared";
import { engineOfImage } from "./detect.js";
import {
	ENV_KEYS_SCRIPT,
	MYSQL_DUMP_SCRIPT,
	MYSQL_LOAD_SCRIPT,
	POSTGRES_DUMP_SCRIPT,
	POSTGRES_LOAD_SCRIPT,
} from "./scripts.js";

// Databases as a fake behind `DockerDriver.execStream`: the unit tests use it, and so does the mock host (NEO_HOST=mock), so the
// dumps can be tried in the panel and in e2e without a database. Each container holds a few "rows"; a dump prints them as
// `INSERT` lines under the header of its engine, and a load takes them back from its input.

export interface FakeDatabaseCall {
	container: string;
	kind: "env" | "dump" | "load" | "other";
	argv: string[];
	/** The state of the container when the script ran (a dump of a stopped stack cannot run). */
	state: string;
}

/** What the mock does when a script runs: set a `fail` entry to make a dump or a load of a container fail. */
export class FakeDatabases {
	/** The rows of each container (by container id as the driver lists it); a container nobody wrote to holds `row-1`. */
	rows = new Map<string, string[]>();
	calls: FakeDatabaseCall[] = [];
	/** `container id` or `*` -> how its dump or load fails (the command's exit code and standard error). */
	fail = new Map<string, { code: number; stderr: string }>();
	/** Called when a load starts, before its input is read (a test looks at the stack then). */
	onLoad: (() => Promise<void> | void) | null = null;
	/** The variable names `ENV_KEYS_SCRIPT` prints, by image name; the default is by engine. */
	envKeys = new Map<string, string[]>();

	constructor(
		private readonly docker: {
			containers(filter?: {
				project?: string;
				all?: boolean;
			}): Promise<ContainerRecord[]>;
		},
	) {}

	rowsOf(container: string): string[] {
		const known = [...this.rows.keys()].find(
			(k) => k === container || k.startsWith(container),
		);
		return known ? [...(this.rows.get(known) ?? [])] : ["row-1"];
	}

	setRows(container: string, rows: string[]): void {
		this.rows.set(container, [...rows]);
	}

	private async containerOf(id: string): Promise<ContainerRecord | undefined> {
		return (await this.docker.containers({ all: true })).find(
			(c) => c.id === id || c.id.startsWith(id) || id.startsWith(c.id),
		);
	}

	private failure(container: ContainerRecord) {
		return this.fail.get(container.id) ?? this.fail.get("*");
	}

	execStream = async (
		spec: ExecStreamSpec,
	): Promise<{ code: number | null; stderr: string }> => {
		const container = await this.containerOf(spec.container);
		if (!container) throw new NeoError("NOT_FOUND", "No such container");
		if (container.state !== "running")
			throw new NeoError("CONFLICT", "the container is not running");
		const script =
			spec.argv[0] === "sh" && spec.argv[1] === "-c" ? spec.argv[2] : "";
		const write = (text: string) => spec.stdout?.write(text);
		const record = (kind: FakeDatabaseCall["kind"]) =>
			this.calls.push({
				container: container.id,
				kind,
				argv: spec.argv,
				state: container.state,
			});
		const engine = engineOfImage(container.image);
		if (script === ENV_KEYS_SCRIPT) {
			record("env");
			const keys =
				this.envKeys.get(container.image) ??
				(engine === "postgres"
					? ["PATH", "POSTGRES_PASSWORD"]
					: engine
						? ["PATH", "MARIADB_ROOT_PASSWORD"]
						: ["PATH"]);
			write(`${keys.join("\n")}\n`);
			return { code: 0, stderr: "" };
		}
		if (script === POSTGRES_DUMP_SCRIPT || script === MYSQL_DUMP_SCRIPT) {
			record("dump");
			const failed = this.failure(container);
			if (failed) return { code: failed.code, stderr: failed.stderr };
			const header =
				script === POSTGRES_DUMP_SCRIPT
					? "--\n-- PostgreSQL database cluster dump\n--\n"
					: `-- ${container.image.includes("mysql") ? "MySQL" : "MariaDB"} dump 10.19\n`;
			write(header);
			for (const row of this.rowsOf(container.id)) write(`INSERT ${row};\n`);
			return { code: 0, stderr: "" };
		}
		if (script === POSTGRES_LOAD_SCRIPT || script === MYSQL_LOAD_SCRIPT) {
			record("load");
			await this.onLoad?.();
			let text = "";
			if (spec.stdin)
				for await (const chunk of spec.stdin) text += String(chunk);
			const failed = this.failure(container);
			if (failed) return { code: failed.code, stderr: failed.stderr };
			this.rows.set(
				container.id,
				text
					.split("\n")
					.filter((l) => l.startsWith("INSERT "))
					.map((l) => l.slice("INSERT ".length, -1)),
			);
			return { code: 0, stderr: "" };
		}
		record("other");
		spec.stdin?.resume();
		return { code: 0, stderr: "" };
	};
}
