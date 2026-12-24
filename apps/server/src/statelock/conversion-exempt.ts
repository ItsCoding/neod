import { execFile } from "node:child_process";
import { StackBackupConfig } from "@neo/shared";
import { eq } from "drizzle-orm";
import {
	type LiveStackVolume,
	nothingToBackUp,
} from "../backups/docker/eligibility.js";

// `neo-unlock conversion-exempt` (review 11, I2): phase 1 of the conversion (install/tools/state-lock/copy.sh) asks neo, on the running host, which
// stacks have nothing to back up. While the state is off the NUC's root the visit refuses every stack without a recent backup, except these (a
// backup of them is refused, so they can never have one). The answer follows the rule of the backup service itself (backups/docker/eligibility.ts):
// it starts from the stack's live Docker volumes, so a volume the stored settings do not name counts as backed up. It also lists every Docker volume
// of the host: the visit voids the exemption when a volume folder appears that this list does not know (one made after phase 1).
// Output, one per line: `stack <name>` for each stack with nothing to back up, then `volume <name>` for each Docker volume.

export interface ConversionExemptDeps {
	/** Every stack of this server (not one on another computer) with its stored backup settings (the raw JSON of backup_stack.config, undefined without a row), or null when unreadable. */
	stacks: () => Promise<{ name: string; config: unknown }[] | null>;
	/** Every Docker volume of the host with its compose project and NAS share (labels), or null when Docker cannot be asked. */
	volumes: () => Promise<
		{ name: string; stack: string | null; nfs: boolean }[] | null
	>;
}

export type ConversionExempt =
	| { ok: true; stacks: string[]; volumes: string[] }
	| { ok: false; error: string };

export async function conversionExempt(
	d: ConversionExemptDeps,
): Promise<ConversionExempt> {
	const [stacks, volumes] = await Promise.all([d.stacks(), d.volumes()]);
	if (stacks === null)
		return { ok: false, error: "neod's stacks could not be read" };
	if (volumes === null)
		return { ok: false, error: "Docker's volumes could not be listed" };
	const exempt = stacks
		.filter((s) => {
			const parsed = StackBackupConfig.safeParse(s.config);
			const live: LiveStackVolume[] = volumes
				.filter((v) => v.stack === s.name)
				.map((v) => ({ name: v.name, nfs: v.nfs }));
			return nothingToBackUp(parsed.success ? parsed.data : null, live);
		})
		.map((s) => s.name)
		.sort();
	return {
		ok: true,
		stacks: exempt,
		volumes: volumes.map((v) => v.name).sort(),
	};
}

/** `docker volume ls` lines: name, compose project, NAS share (the labels VolumeService reads), tab-separated. */
export function parseVolumeLines(
	text: string,
): { name: string; stack: string | null; nfs: boolean }[] {
	return text
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => {
			const [name = "", project = "", nas = ""] = l.split("\t");
			return { name, stack: project === "" ? null : project, nfs: nas !== "" };
		})
		.filter((v) => v.name !== "");
}

export interface RealConversionExemptOptions {
	dbPath: string;
	docker?: string;
}

export function realConversionExemptDeps(
	o: RealConversionExemptOptions,
): ConversionExemptDeps {
	return {
		stacks: async () => {
			let close: (() => void) | undefined;
			try {
				// loaded when needed: a native module that does not load must not stop `neo-unlock` itself
				const { openDb } = await import("../db/open.js");
				const { backupStack, stack } = await import("../db/schema.js");
				const db = openDb(o.dbPath);
				close = () => db.$client.close();
				const configs = new Map(
					db
						.select()
						.from(backupStack)
						.all()
						.map((r) => [r.stackId, r.config]),
				);
				return db
					.select({ id: stack.id, name: stack.name })
					.from(stack)
					.where(eq(stack.box, "local"))
					.all()
					.map((s) => ({ name: s.name, config: configs.get(s.id) }));
			} catch {
				return null;
			} finally {
				close?.();
			}
		},
		volumes: () =>
			new Promise((resolve) => {
				execFile(
					o.docker ?? "docker",
					[
						"volume",
						"ls",
						"--format",
						'{{.Name}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "dev.neo.nas"}}',
					],
					{ maxBuffer: 16 * 1024 * 1024 },
					(err, stdout) =>
						resolve(err ? null : parseVolumeLines(String(stdout))),
				);
			}),
	};
}
