import type { RiskCode, StackFilesChanged } from "./stacks.js";

/**
 * The stack jobs are split into plan (validation, risk check, secrets, override: reads the database and the vault) and apply
 * (files, pull, start, verify: reads neither). What plan hands to apply is a `StackApplyInput`, what apply hands back is a
 * `StackApplyResult`. Today both run in the same job process; the input is plain data on purpose.
 */

/** `deploy` and `remove` are the two big ones; the others are the actions of `stack.action` (`up`, `down`, ...). */
export type StackApplyAction =
	| "deploy"
	| "remove"
	| "up"
	| "down"
	| "restart"
	| "stop"
	| "start"
	| "pause"
	| "unpause";

/** The checked Compose model (JSON): what `up` runs. */
export type StackApplyModel = {
	services: Record<string, unknown>;
	[key: string]: unknown;
};

export type StackApplyImage = {
	service: string;
	image: string;
	digest: string | null;
};

export type StackApplyInput = {
	v: 1;
	jobId: string;
	stackId: string;
	name: string;
	action: StackApplyAction;
	/** The revision a deploy is for. */
	revision: number | null;
	/** What the owner (or a git checkout) put in the project folder. Decides the files snapshot and the git handling. */
	sourceKind: "inline" | "directory" | "git";
	/** The commit a git stack deploys. */
	commit: string | null;
	/** Plain and secret variables as `stack.env` and `secrets.env` are written. Never in a log, a job row or a revision. */
	env: { plain: Record<string, string>; secret: Record<string, string> };
	/** Plan's output: the model, the project's `.env` as it was at the check, the override. */
	frozen: StackApplyModel;
	frozenEnv: string;
	override: string;
	hooks: { pre: string; post: string };
	/** `down` first: the LAN access or a subnet changed, and Compose does not change a network in place. */
	recreateNetworks: boolean;
	registryAuth: { host: string; username: string; password: string }[];
	/** The files of an inline stack's folder are saved after the pull; `null`: they are not versioned. */
	snapshot: {
		keepRevs: number[];
		previousCommit: string | null;
		exclude: string[];
	} | null;
	/** The `neo-proxy` address each published service must have when the stack runs (Verify). */
	proxyIps: Record<string, string>;
	/** For `remove`. */
	remove: {
		composeDir: string;
		composeFile: string;
		projectDir: string;
		neoDir: string;
		projectsRoot: string;
		removeVolumes: boolean;
		removeProjectDir: boolean;
	} | null;
	/** An action on one service (`up`, `restart`, ...). */
	service: string | null;
	/** `up` after Docker lost its layers: every container is made again, its image fetched. `stopped`: made, not started. */
	recreate?: "started" | "stopped";
	/** For a stack on another box: the files it writes there, the hash of what it was checked with, and its LAN port. */
	files?: { path: "compose.yaml"; text: string }[];
	modelHash?: string;
	directPort?: number | null;
	/** For the owner file on that box. */
	box?: string;
	createdBy?: string;
};

export type StackApplyResult = {
	images: StackApplyImage[];
	filesCommit: string | null;
	filesChanged: StackFilesChanged | null;
	filesNote: string | null;
	note: string | null;
	durationMs: number;
	/** The last step apply reached (its label). */
	step: string;
};

/** What plan decided, kept for the settling of the revision (nothing secret). */
export type StackPlanSummary = {
	risks: RiskCode[];
	riskKeys: string[];
	overrideText: string;
	commit: string | null;
};
