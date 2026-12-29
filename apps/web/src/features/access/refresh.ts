/**
 * What a changed level reads again: only what belongs to the apps whose level changed. The first part of a query key says
 * which apps its answer comes from (the server's map, `access/map.ts`, by what the query calls).
 */
import type { AppId } from "@neo/shared";
import type { Query, QueryClient } from "@tanstack/react-query";

const TERMINALS = ["hostTerminal", "shells"] as const;
const SETTINGS = ["settings"] as const;
const DOCKER = ["docker"] as const;
const NETWORK = ["network"] as const;

/** An empty list: the answer is the same at every level. */
const APPS_OF_QUERY: Readonly<Record<string, readonly AppId[]>> = {
	access: [],
	activity: ["activity"],
	apiTokens: SETTINGS,
	"app-login": SETTINGS,
	approvals: SETTINGS,
	assistant: ["assistant"],
	"assistant-access": ["assistant"],
	attention: ["activity"],
	auth: [],
	autoUpdate: SETTINGS,
	backups: SETTINGS,
	boxes: SETTINGS,
	catalog: DOCKER,
	claude: TERMINALS,
	connectivity: NETWORK,
	desktop: ["serviceApps", "publishing"],
	devices: SETTINGS,
	disk: ["activity", "settings"],
	docker: DOCKER,
	drop: ["drop"],
	features: [],
	files: ["files", "shells"],
	guests: SETTINGS,
	health: [],
	home: ["notes"],
	host: [],
	"icloud-immich": SETTINGS,
	iso: ["machines"],
	jobs: SETTINGS,
	lan: NETWORK,
	look: ["settings", "machines", "shells"],
	"machine-files": ["files", "shells"],
	machines: ["machines", "shells", "publishing"],
	maintenance: SETTINGS,
	media: ["media"],
	memory: ["memory"],
	"memory-invite": ["memory"],
	neoUpdate: SETTINGS,
	netflows: NETWORK,
	network: ["publishing"],
	notes: ["notes"],
	notifications: SETTINGS,
	ops: SETTINGS,
	processes: ["activity"],
	settings: ["settings", "docker"],
	"sign-in-provider": SETTINGS,
	speedtest: NETWORK,
	sshKeys: SETTINGS,
	stacks: DOCKER,
	statelock: SETTINGS,
	storage: SETTINGS,
	terminal: TERMINALS,
	totp: SETTINGS,
	updates: SETTINGS,
	vault: ["settings", "shells"],
	vscode: TERMINALS,
};

/** Answers that the levels of further apps trim, by the first two parts of their key. */
const TRIMMED: Readonly<Record<string, readonly AppId[]>> = {
	"activity.boxes": ["activity", "settings"],
	"desktop.services": ["serviceApps", "publishing", "docker"],
	"lan.topology": ["network", "machines", "docker", "publishing"],
};

/** Values the cache holds for the page itself: what the owner has typed and not sent. */
const TYPED: ReadonlyArray<readonly string[]> = [["home", "today-draft"]];

/** The apps a query's answer comes from; undefined for a key nobody listed, which any change reads again. */
export function appsOfQuery(
	key: readonly unknown[],
): readonly AppId[] | undefined {
	const [first, second] = key;
	if (typeof first !== "string") return undefined;
	const two = `${first}.${String(second)}`;
	if (Object.hasOwn(TRIMMED, two)) return TRIMMED[two];
	return Object.hasOwn(APPS_OF_QUERY, first) ? APPS_OF_QUERY[first] : undefined;
}

/**
 * Reads what belongs to these apps again. What nothing on the page shows is dropped, so it is read anew when it is asked for
 * and not shown from memory. A query marked `meta: { once: true }` makes something when it runs and is left alone.
 */
export function refreshFor(
	client: QueryClient,
	changed: readonly AppId[],
): void {
	if (changed.length === 0) return;
	const predicate = (query: Query) => {
		const key = query.queryKey;
		if (query.meta?.once) return false;
		if (TYPED.some((typed) => typed.every((part, i) => key[i] === part)))
			return false;
		const apps = appsOfQuery(key);
		return !apps || apps.some((app) => changed.includes(app));
	};
	client.removeQueries({ type: "inactive", predicate });
	void client.invalidateQueries({ predicate });
}
