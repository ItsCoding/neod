import {
	type ComposeCheck,
	type ComposeFileName,
	type CreateStackInput,
	EnvKey,
	type GitAccessResult,
	type RiskCode,
	SECRET_KEY_RE,
	type StackDataPlace,
	type StackSource,
	tryParseGitUrl,
} from "@neo/shared";

export type WizardSource = "inline" | "dir" | "git";

export type EnvRow = {
	/** Stable React key; rows are edited in place. */
	id: number;
	key: string;
	kind: "plain" | "secret";
	value: string;
};

export type GitTest =
	| { state: "idle" }
	| { state: "testing" }
	| { state: "ok"; head: string | null }
	| { state: "fail"; error: string }
	/** An ssh host neo has not seen: the owner compares the fingerprints and confirms (`trustHost`). */
	| {
			state: "hostkey";
			hostKey: NonNullable<GitAccessResult["hostKey"]>;
			error: string;
	  };

export type WizardState = {
	step: number;
	/** The box it is made on; "local" is this server, and the only one while there is no second box. */
	box: string;
	src: WizardSource;
	/** The inline compose file. */
	text: string;
	dir: string;
	composeFile: ComposeFileName | null;
	git: {
		url: string;
		branch: string;
		path: string;
		auth: "deployKey" | "none";
		auto: "poll" | "webhook" | "manual";
		pollMinutes: 1 | 5 | 15 | 60;
		test: GitTest;
		/** The id of this setup's deploy key: one setup, one key, until it is given up or a new one is asked for. */
		draftId: string;
		/** The fingerprint of the key shown last: the test of the access counts for that key only. */
		keyFp?: string;
	};
	name: string;
	touchedName: boolean;
	tags: string[];
	description: string;
	/** The disk of the app's data. */
	dataPlace: StackDataPlace;
	env: EnvRow[];
	/** Which source the env rows were seeded for, so changing the source reseeds them. */
	envFor: string;
	/** Reachable by name on the private network (the gateway), with the service and port it targets. */
	internal: { on: boolean; target: string };
	/**
	 * A stack on another box: its direct port. `on` and `port` are null until the owner touches them, and `target` "" until
	 * one is chosen; what is proposed then is in `direct.ts`.
	 */
	direct: { on: boolean | null; target: string; port: string | null };
	publish: boolean;
	pub: {
		label: string;
		zone: string;
		target: string;
		access: "access" | "public";
		emails: string[];
	};
	acknowledged: RiskCode[];
	deploy: boolean;
	/** What a handed-over compose file says about itself (the App Store's reason for "by hand"). */
	note: string | null;
};

/** The starter file of the Compose source (the dummy's hello-world web server). */
export const STARTER = `services:
  web:
    image: busybox:1.36
    command: ["httpd", "-f", "-p", "8080"]
    restart: unless-stopped
`;

export const initialState = (): WizardState => ({
	step: 0,
	box: "local",
	src: "inline",
	text: STARTER,
	dir: "",
	composeFile: null,
	git: {
		url: "",
		branch: "main",
		path: "compose.yaml",
		auth: "deployKey",
		auto: "poll",
		pollMinutes: 5,
		test: { state: "idle" },
		draftId: crypto.randomUUID(),
	},
	name: "",
	touchedName: false,
	tags: [],
	dataPlace: "system",
	description: "",
	env: [],
	envFor: "",
	internal: { on: true, target: "" },
	direct: { on: null, target: "", port: null },
	publish: false,
	pub: { label: "", zone: "", target: "", access: "access", emails: [] },
	acknowledged: [],
	deploy: true,
	note: null,
});

let rowId = 1;
export const newRow = (partial: Partial<EnvRow> = {}): EnvRow => ({
	id: rowId++,
	key: "",
	kind: "plain",
	value: "",
	...partial,
});

export const STEPS = [
	["source", "Source"],
	["details", "Details"],
	["env", "Environment"],
	["publish", "Publishing"],
	["review", "Review"],
] as const;

/** The steps with a second box: where it runs is asked after what it is. */
export const stepsFor = (second: boolean) =>
	second ? ([STEPS[0], ["where", "Where"], ...STEPS.slice(1)] as const) : STEPS;

/** Key for "the source changed": the env rows are reseeded when it does. */
export const sourceKey = (s: WizardState) => `${s.src}|${s.dir}|${s.git.url}`;

/** `KEY=value` lines to rows. Quotes are removed; names that are not valid env names are skipped. */
export function parseEnvText(text: string, secretsByName: boolean): EnvRow[] {
	const rows: EnvRow[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || !line.includes("=")) continue;
		const at = line.indexOf("=");
		const key = line
			.slice(0, at)
			.trim()
			.replace(/^export\s+/, "");
		const value = line
			.slice(at + 1)
			.trim()
			.replace(/^(["'])(.*)\1$/, "$2");
		if (!EnvKey.safeParse(key).success) continue;
		rows.push(
			newRow({
				key,
				value,
				kind: secretsByName && SECRET_KEY_RE.test(key) ? "secret" : "plain",
			}),
		);
	}
	return rows;
}

/** A random 24-character secret for the generate button. */
export function generateSecret(): string {
	const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** "service:port" of a target select to its parts. */
export function splitTarget(
	target: string,
): { service: string; port: number } | null {
	const at = target.lastIndexOf(":");
	if (at < 1) return null;
	const port = Number(target.slice(at + 1));
	return Number.isInteger(port) && port > 0
		? { service: target.slice(0, at), port }
		: null;
}

export function sourceOf(s: WizardState): StackSource | null {
	if (s.src === "inline") return { kind: "inline" };
	if (s.src === "dir") {
		return s.composeFile
			? { kind: "directory", path: s.dir, composeFile: s.composeFile }
			: null;
	}
	const url = tryParseGitUrl(s.git.url);
	if (!url.ok) return null;
	return {
		kind: "git",
		url: url.value.normalised,
		branch: s.git.branch,
		composePath: s.git.path,
		auth: s.git.auth === "deployKey" ? "deployKey" : "none",
		allowLan: false,
	};
}

/** The `stacks.create` input for the wizard's answers. */
export function buildCreateInput(
	s: WizardState,
	opId: string,
	/** The compose check the Review step showed. */
	check: ComposeCheck | null = null,
	/** The direct port as Review showed it (`boxDirect`); only a stack on another box is made with one. */
	direct: CreateStackInput["direct"] = null,
): CreateStackInput | null {
	const source = sourceOf(s);
	if (!source) return null;
	// an app on another box has no web address yet, whatever the Publishing step still holds
	const far = s.box !== "local";
	const internal = s.internal.on ? splitTarget(s.internal.target) : null;
	const pub = s.publish ? splitTarget(s.pub.target) : null;
	return {
		opId,
		name: s.name,
		source,
		...(far ? { box: s.box } : {}),
		...(!far && s.dataPlace !== "system" ? { dataPlace: s.dataPlace } : {}),
		...(far && direct ? { direct } : {}),
		// with a pasted file go the ticks of Review, for what was shown there and nothing else
		...(s.src === "inline"
			? {
					compose: s.text,
					review: {
						acknowledge: s.acknowledged.filter((r) => check?.risks.includes(r)),
						riskKeys: check?.riskKeys ?? [],
					},
				}
			: {}),
		// the key the owner was shown, and no other one
		...(source.kind === "git" && source.auth === "deployKey"
			? { gitDraftId: s.git.draftId }
			: {}),
		tags: s.tags,
		description: s.description,
		env: s.env
			.filter((r) => r.key !== "")
			.map((r) => ({ key: r.key, kind: r.kind, value: r.value })),
		internal: far ? null : internal,
		publicHostname:
			!far && s.publish && pub
				? {
						label: s.pub.label,
						zone: s.pub.zone,
						service: pub.service,
						port: pub.port,
						access:
							s.pub.access === "access"
								? { mode: "access" as const, emails: s.pub.emails }
								: { mode: "public" as const },
					}
				: null,
		deploy: s.deploy,
	};
}
