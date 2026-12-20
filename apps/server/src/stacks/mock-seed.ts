import { mkdirSync, writeFileSync } from "node:fs";
import type { DockerDriver } from "@neo/host";
import type { RiskCode, StackSource } from "@neo/shared";
import { sha256Hex, writeComposeFile } from "./compose-file.js";
import { COMPOSE } from "./mock-compose.js";
import type { StackService } from "./service.js";
import type { StackRow } from "./store.js";

const DAY = 86_400_000;

interface SeedStack {
	name: string;
	source: "inline" | "directory" | "git";
	tags: string[];
	description: string;
	revisions: number;
}

// The five stacks of the click dummy (`STACKS`); the Docker mock driver already runs their containers.
const SEEDS: SeedStack[] = [
	{
		name: "jellyfin",
		source: "inline",
		tags: ["media", "public"],
		description: "Media server",
		revisions: 3,
	},
	{
		name: "nextcloud",
		source: "directory",
		tags: ["cloud", "files", "public"],
		description: "Files and calendar",
		revisions: 2,
	},
	{
		name: "vaultwarden",
		source: "inline",
		tags: ["security"],
		description: "",
		revisions: 2,
	},
	{
		name: "immich",
		source: "directory",
		tags: ["photos"],
		description: "",
		revisions: 1,
	},
	{
		name: "tracker",
		source: "git",
		tags: ["dev", "bot"],
		description: "",
		revisions: 4,
	},
];

/**
 * `NEO_HOST=mock` with an empty `stack` table: inserts the dummy's five stacks (jellyfin and vaultwarden inline,
 * nextcloud and immich as directories below the projects root, tracker from git) with their revisions. Env variables
 * and the two public hostnames of the dummy are added by the cards that own those tables (3.6, 3.11).
 */
export function seedMockStacks(service: StackService): boolean {
	const { store, roots } = service;
	if (store.list().length > 0) return false;
	const now = service.clockNow();
	let n = 0;
	for (const seed of SEEDS) {
		const id = `mockseed${String(++n).padStart(4, "0")}`;
		let text = COMPOSE[seed.name] ?? "";
		// the end-to-end run of the bind mount backups: jellyfin also binds a folder of the test (NEO_MOCK_STACK_BIND)
		if (seed.name === "jellyfin" && process.env.NEO_MOCK_STACK_BIND)
			text = text.replace(
				"      - jellyfin_cache:/cache\n",
				`      - jellyfin_cache:/cache\n      - ${process.env.NEO_MOCK_STACK_BIND}:/media\n`,
			);
		const dir = `${roots.projects}/${seed.name}`;
		const source: StackSource =
			seed.source === "inline"
				? { kind: "inline" }
				: seed.source === "directory"
					? { kind: "directory", path: dir, composeFile: "compose.yaml" }
					: {
							kind: "git",
							url: "ssh://git@github.com/example/tracker.git",
							branch: "main",
							composePath: "compose.yaml",
							auth: "deployKey",
							allowLan: false,
						};
		const row: StackRow = {
			id,
			name: seed.name,
			source,
			tags: seed.tags,
			description: seed.description,
			autoDeploy: { mode: "manual", pollMinutes: 5 },
			restartPolicy: "compose",
			hooks: { pre: "", post: "" },
			limits: {},
			lanAccess: false,
			composeDraft: seed.source === "inline" ? text : null,
			draftSha256: seed.source === "inline" ? sha256Hex(text) : null,
			deployedRev: seed.revisions,
			approval: null,
			direct: null,
			createdAt: now - 30 * DAY,
			updatedAt: now - 30 * DAY,
		};
		store.insert(row);
		// deployed before: stop, start and restart need the files of the last deploy
		const layout = service.layoutOf(row);
		mkdirSync(layout.neoDir, { recursive: true, mode: 0o700 });
		writeFileSync(layout.override, "services: {}\n", { mode: 0o600 });
		if (seed.source !== "git") {
			if (seed.source === "directory") mkdirSync(dir, { recursive: true });
			writeComposeFile(`${dir}/compose.yaml`, text);
		}
		for (let rev = 1; rev <= seed.revisions; rev++) {
			store.insertRevision({
				stackId: id,
				rev,
				at: now - (seed.revisions - rev + 1) * 3 * DAY,
				trigger: rev === 1 ? "create" : "manual",
				message: rev === 1 ? "Initial deploy" : `Deploy r${rev}`,
				commit: seed.source === "git" ? `a1b2c3${rev}` : null,
				composeText: text,
				composeSha256: sha256Hex(text),
				envPlain: {},
				secretKeys: [],
				overrideText: null,
				images: [],
				risks: [] as RiskCode[],
				riskKeys: [],
				lanAccess: false,
				result: "succeeded",
				durationMs: 38_000,
				note: null,
				jobId: null,
				filesCommit: null,
				filesChanged: null,
				filesNote: null,
			});
		}
	}
	// The dummy's variables (secrets are sealed; without the secret key they are left out).
	const vars: [string, string, "plain" | "secret", string][] = [
		["jellyfin", "TZ", "plain", "Europe/Berlin"],
		["jellyfin", "ADMIN_TOKEN", "secret", "s3cret-admin-token"],
		["nextcloud", "POSTGRES_PASSWORD", "secret", "pg-pass-1234"],
	];
	for (const [stack, key, kind, value] of vars) {
		if (kind === "secret" && !service.secretsAvailable) continue;
		service.env.set(stack, key, kind, value);
	}
	return true;
}

/** The dummy's immich is stopped; the Docker mock seeds all five projects running. */
export async function stopSeededStoppedStacks(
	docker: DockerDriver,
): Promise<void> {
	for (const container of await docker.containers({ all: true }))
		if (container.project === "immich" && container.state === "running")
			await docker.containerAction(container.id, "stop");
}
