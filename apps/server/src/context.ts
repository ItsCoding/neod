import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { HostDrivers, JobRunner, SpawnTextPty } from "@neo/host";
import { type FeatureId, NeoError } from "@neo/shared";
import type { CreateFastifyContextOptions } from "@trpc/server/adapters/fastify";
import type { Follow } from "./access/follow.js";
import type { Network } from "./access/network.js";
import type { AccessService } from "./access/service.js";
import type { BoxActivity } from "./activity/boxes.js";
import type { ProcessesService } from "./activity/processes.js";
import type { LatestOnly } from "./activity/procs/history-query.js";
import type { ProcessOverview } from "./activity/procs/overview.js";
import type { ActivityService } from "./activity/service.js";
import type { TokenService } from "./api-tokens/service.js";
import type { AssistantAccess } from "./app-login/assistant-access.js";
import type { PassKeys } from "./app-login/keys.js";
import type { AppOffload } from "./apps/offload.js";
import type { AppService } from "./apps/service.js";
import type { AppsSettingsService } from "./apps/settings.js";
import type { AssistantService } from "./assistant/service.js";
import type { AssistantOptions } from "./assistant/wiring.js";
import type { AttentionSource } from "./attention.js";
import { overPlainHttp } from "./auth/session-transport.js";
import type { Auth, Session } from "./auth/sessions.js";
import type { AutoUpdateService } from "./autoupdate/service.js";
import type { DockerBackupService } from "./backups/docker/service.js";
import type { BackupService } from "./backups/engine.js";
import type { ItemsService } from "./backups/items/service.js";
import type { BackupScheduler } from "./backups/scheduler.js";
import type { ServersService } from "./backups/servers/service.js";
import type { BoxService } from "./boxes/service.js";
import type { CatalogService } from "./catalog/service.js";
import type { CatchUpGate } from "./catchup.js";
import type { ApprovalService } from "./claude-view/approval/service.js";
import type { ClaudeBridgeServices } from "./claude-view/bridge/services.js";
import type { EventHub } from "./claude-view/events.js";
import type { ClaudeServers } from "./claude-view/servers.js";
import type { ClaudeViewService } from "./claude-view/service.js";
import type { TmuxSender } from "./claude-view/tmux-sender.js";
import type { CloudflareService } from "./cloudflare/service.js";
import type {
	ConnectivityOptions,
	ConnectivityParts,
} from "./connectivity/wire.js";
import type { ConsoleTickets } from "./console/tickets.js";
import type { Csrf } from "./csrf.js";
import type { Db } from "./db/open.js";
import type { AppTargets } from "./desktop/app-target.js";
import type { DesktopApps } from "./desktop/apps.js";
import type { ServiceGrants } from "./desktop/grants.js";
import type { DesktopServices } from "./desktop/service.js";
import type { WallpaperStore } from "./desktop/wallpaper.js";
import type { DiskAttention } from "./disk/attention.js";
import type { DataDisks } from "./disk/data-disks/service.js";
import type { DockerStore } from "./disk/docker-store/service.js";
import type { DriveHealthService } from "./disk/health/service.js";
import type { OwnersByBox } from "./disk/owners.js";
import type { DiskService } from "./disk/service.js";
import type { DiskStore } from "./disk/store.js";
import type { DiskUseService } from "./diskuse/service.js";
import type { DnsDeps, DnsService } from "./dns/service.js";
import type { ImageProjectService } from "./docker/image-projects/service.js";
import type { DockerServices } from "./docker/services.js";
import type { StackIcons } from "./docker/stack-icons.js";
import type { DropCleanup } from "./drop/cleanup.js";
import type { DropDevices } from "./drop/devices.js";
import type { DropEvents } from "./drop/events.js";
import type { DropItems } from "./drop/items.js";
import type { DropLinks } from "./drop/links.js";
import type { DropRooms } from "./drop/rooms.js";
import type { DropStorage } from "./drop/storage.js";
import type { DropUploads } from "./drop/uploads.js";
import type { BuildMachineFiles, MachineFiles } from "./files/machines.js";
import type { ArchiveTicketValue } from "./files/routes.js";
import type { FilesService } from "./files/service.js";
import type { Tickets } from "./files/tickets.js";
import type { GatewayDeps, GatewayService } from "./gateway/service.js";
import type { GitExec } from "./git/git.js";
import type { GitStacks } from "./git/service.js";
import type { GitSourceDeps } from "./git/source.js";
import type { RestartGate } from "./host-settings/gate.js";
import type { HwcheckService } from "./hwcheck/service.js";
import { ingressOf, tunnelGateOf } from "./ingress/mark.js";
import type { NasRules, NasService } from "./iso/nas.js";
import type { UploadStore } from "./iso/upload.js";
import type { JobService } from "./jobs/service.js";
import type { LanOptions, LanParts } from "./lan/wire.js";
import type { DiskMoves } from "./machines/disk-move.js";
import type { MachineEventLog } from "./machines/event-log.js";
import type { FirstStarts } from "./machines/first-start.js";
import type { DiskGuard } from "./machines/guard.js";
import type { Moves } from "./machines/move-wiring.js";
import type { MachineService } from "./machines/service.js";
import type { TerminalAccessService } from "./machines/terminal-access.js";
import type { VmMetricsService } from "./machines/vm-metrics.js";
import type { WebAddressService } from "./machines/web-address.js";
import type { Maintenance } from "./maintenance/wiring.js";
import type { MediaService } from "./media/service.js";
import type { MetricsService } from "./metrics/service.js";
import type { NetflowsService } from "./netflows/service.js";
import type { NotesService } from "./notes/events.js";
import type { NotifyService } from "./notify/service.js";
import type { PanelPolicy } from "./panel-policy.js";
import type { PrebootHost } from "./preboot-host/service.js";
import type { Publishing } from "./publishing/service.js";
import type { SpeedtestOptions, SpeedtestParts } from "./speedtest/wire.js";
import type { SshServerService } from "./ssh-servers/service.js";
import type { StackData } from "./stacks/data/service.js";
import type { StackMounts } from "./stacks/mounts.js";
import type { NasStorage } from "./stacks/nas.js";
import type { StackService } from "./stacks/service.js";
import type { UnlockLog } from "./statelock/log.js";
import type { StorageDeps, StorageService } from "./storage/service.js";
import type { TerminalRegistry } from "./terminal/registry.js";
import type { RefusalAudit } from "./terminal/ws.js";
import type { NeoUpdateOptions } from "./updates/neo-wiring.js";
import type { NeoUpdateService } from "./updates/service.js";
import type { UpdatesServices } from "./updates/wiring.js";
import type { VsCodeServers } from "./vscode/servers.js";
import type { VsCodeService } from "./vscode/service.js";

export interface AppConfig {
	/** Exact origins (`https://neo.example`) allowed on mutations and WebSocket upgrades. */
	origins: string[];
	features: FeatureId[];
	version: string;
	/** Built web app to serve, with `index.html` as the fallback for client-side routes. */
	webDist?: string;
	/** `NEO_COOKIE_SECURE`; see `useSecureCookie`. */
	cookieSecure: CookieSecure;
	/** The server's settings file (`neo.env`), shown by Settings > Advanced; without it there is none to show. */
	envFile?: string;
	/** What the server runs with, to tell a saved value from a running one; `process.env` when not given. */
	runningEnv?: Readonly<Record<string, string | undefined>>;
	/** `NEO_LOGIN_USER`: the account terminal sessions run as. */
	loginUser?: string;
	/** `NEO_PORT`: where this server listens, which the gateway's panel route points at. Default 8080. */
	port?: number;
	/** The mock host of the e2e specs only (`NEO_HOST=mock` and `NEO_MOCK_NETWORK_HEADER=1`): `x-neo-mock-network` sets the request's network. */
	mockNetworkHeader?: boolean;
}

export { registerOriginSource } from "./panel-policy.js";

export type CookieSecure = "auto" | "true" | "false";

export const isHttps = (origin: string) => origin.startsWith("https://");

/**
 * Whether the session cookie of this request is `__Host-neo_session; Secure` (true) or the plain-HTTP `neo_session` (false).
 * `auto`: all-https origins are secure, all-http are not, and with a mixed list the request's own Origin decides,
 * so an https page never gets a cookie without Secure.
 */
export function useSecureCookie(
	mode: CookieSecure,
	origins: string[],
	requestOrigin: string | undefined,
): boolean {
	if (mode !== "auto") return mode === "true";
	if (origins.every(isHttps)) return true;
	if (origins.every((o) => !isHttps(o))) return false;
	return requestOrigin !== undefined && isHttps(requestOrigin);
}

/**
 * The long-lived services the VM routers use. `machines` is narrowed to its class by the task that builds it
 * (2a.16); `guard` is permissive until 2a.21.
 */
export interface AppServices {
	/** A line for the server's log, for a fault a call answers around instead of failing. */
	warn?: (message: string) => void;
	jobs: JobService;
	/** What a restart of neod would cut off, and whether new work is held back for one. Always present in the app. */
	restart?: RestartGate;
	/** Restart and switch-off of this server and the boxes, and their services. Always present in the app; tests may leave it out. */
	ops?: import("./hostops/wire.js").HostOps;
	/** What is open and follows the access policy (`access/follow.ts`). Always present in the app; tests may leave it out. */
	follow?: Follow;
	/** The network access policy at run time: the network classifier. Always present in the app; tests may leave it out. */
	access?: AccessService;
	/** API tokens (MCP access): the table, the call log and the check of a token session. Always present in the app; tests may leave it out. */
	apiTokens?: TokenService;
	/** Memory (the stored sessions of the owner's computers). Present when `memory` is in the features list. */
	memory?: import("./memory/wiring.js").Memory;
	/** The unlock log of the encrypted state volume (migration 0054). Present when the host is built with the state lock configured; main.ts makes it. */
	statelock?: UnlockLog;
	/** Preboot disk encryption: the facts the root helper reads (Settings > Sign-in security, Home, the lockout watch). Present when the host is built for it; main.ts makes it. */
	preboot?: PrebootHost;
	/** Present when `machines` is in the features list. */
	machines?: MachineService;
	/** The first starts neod set up: new systems and copies of machines; present with `machines`. */
	firstStarts?: FirstStarts;
	/** Moving a machine to the other box (start deps and the recovery); present with `machines` and the boxes. */
	moves?: Moves;
	/** Moving one disk of a machine to another place of this server. */
	diskMoves?: DiskMoves;
	/** Where the data of the apps of this server lies. */
	stackData?: StackData;
	/** Chunked ISO uploads; present with `machines`. */
	uploads?: UploadStore;
	/** Where disk exports are made and kept, and where they are staged; present with `machines`. */
	exports?: { dir: string; stagingDir: string };
	/** The NAS folder of the image library; present with `machines`. */
	nas?: NasService;
	/** CPU, memory, disk and network history of the machines; present with `machines`. */
	vmMetrics?: VmMetricsService;
	/** The Logs tab; present with `machines`. */
	machineLog?: MachineEventLog;
	/** One-time tickets for the console WebSocket; present with `machines`. */
	consoleTickets?: ConsoleTickets;
	/** Terminal access of machines (enrolment); present with `machines` and `terminal.vms`. */
	terminalAccess?: TerminalAccessService;
	/** Caddy's configuration, the routes and the certificate status; present with the feature `gateway`. */
	gateway?: GatewayService;
	/** The private DNS (dnsmasq) of the gateway; present with the feature `gateway`. */
	dns?: DnsService;
	/** The web address of machines (a gateway route per machine); present with `machines`, `gateway` and `machines.web-address`. */
	webAddress?: WebAddressService;
	/** NFS shares under /mnt/neo (4.2b); present with `settings.storage` or `machines.iso-nas`. Phase 3 and backups consume it. */
	storage?: StorageService;
	/** What the storage registry reads (Disk > Where things are): the settings, the shares, the stack folders, the machines. Present with `storage`. */
	storageWhere?: (o?: {
		/** The login user's home folder, when the caller knows it: it is then not asked for. */
		home?: string;
		/** The machines' disks from their definitions alone, which touches no disk (a silent share would hold that). */
		definitions?: boolean;
	}) => Promise<import("./storage/where.js").WhereDeps>;
	/** VM backups (4.3); present with `machines.backups`, `machines` and the storage service. */
	backups?: BackupService;
	/** The one scheduler of every kind of backup (4.3b); phase 3 registers the `stack` subject kind on it. */
	backupScheduler?: BackupScheduler;
	/** The items layer of the Backups app (B1): every backed-up thing in one list; present with VM or Docker backups. */
	backupItems?: ItemsService;
	/** The iCloud archive (`backups.icloud`): present with the items layer, Docker and the vault key. */
	icloud?: import("./backups/icloud/service.js").ICloudService;
	/** The Google Photos import (`backups.takeout`): present with Docker. */
	takeout?: import("./backups/takeout/service.js").TakeoutService;
	/** E-mail and Web Push notifications (B7). Always present in the app; tests may leave it out. */
	notify?: NotifyService;
	/** A failure where nothing else would hear it (a timer of a feed): logged by its name alone. Tests may leave it out. */
	failure?: (what: string, error: unknown) => void;
	/** Other servers over SSH (B6): their keys, tests and items; present with the items layer, the Docker backups and a remote driver. */
	backupServers?: ServersService;
	guard: DiskGuard;
	// Phase 3 (card 3.0): each is `unknown` until the card that builds the service narrows it. Present with `docker`.
	/** The stack engine (3.3, 3.5, 3.6, 3.7). */
	stacks?: StackService;
	stackSleep?: import("./sleep/service.js").StackSleep;
	/** Git sources of stacks: deploy keys, access test, polling, webhooks (3.4). Present with `stacks`. */
	git?: GitStacks;
	/** Internal names, direct ports and LAN access of stacks, and the tunnel server input (3.8). Present with `stacks`. */
	publishing?: Publishing;
	/** Items other services add to Home's attention list (git polling 3.4, the NAS watch 3.18, the Assistant). */
	attentionSources?: AttentionSource[];
	/** The shares Docker may use: 2c's StorageService (3.18). */
	nasStorage?: NasStorage;
	/** The mounts of stacks and the NAS shares they depend on (3.18). Present with `dockerServices`. */
	stackMounts?: StackMounts;
	stackIcons?: StackIcons;
	/** The App Store's catalog and installs (docs/app-store.md). Present with `stacks`. */
	catalog?: CatalogService;
	/** Images, volumes, networks, registries and logs (3.9, 3.10, 3.18). */
	dockerServices?: DockerServices;
	/** Image projects: folders with a Dockerfile that neo builds into local/<name> images. Present with `dockerServices`. */
	imageProjects?: ImageProjectService;
	/** App builder: apps are image projects with two stacks (create, release, undo, activity). Present with `imageProjects`, `stacks` and `publishing`. */
	apps?: AppService;
	/** The app folder and the offload settings (`apps.root`, `apps.offload`); present with `apps`. */
	appsSettings?: AppsSettingsService;
	/** Offload of idle apps to a share and load back; present with `apps`. */
	appsOffload?: AppOffload;
	/** The Cloudflare account, tunnel and Access (3.11, 3.12). */
	cloudflare?: CloudflareService;
	/** Docker volume and stack-folder backups (4.4). */
	dockerBackups?: DockerBackupService;
	/** The Desktop view's service apps (list, open, probe, access); present with `desktop`, `desktop.services` and `gateway`. */
	desktop?: DesktopServices;
	/** Tickets and grants of desktop-only apps (in memory); present with `desktop`. */
	serviceGrants?: ServiceGrants;
	/** The owner's leaves for the Assistant to use an app; present with `app-login` and `gateway`. */
	assistantAccess?: AssistantAccess;
	/** The keys that sign the pass apps are told; present with `app-login` and `gateway`. */
	passKeys?: PassKeys;
	/** The custom wallpaper's folder (spec 9.8); present with `desktop`. */
	wallpaper?: WallpaperStore;
	/** The target check and resolution of custom LAN apps (9.11); present with `gateway`. */
	appTargets?: AppTargets;
	/** The owner's custom apps and the detected sources (9.5); present with `desktop`. */
	desktopApps?: DesktopApps;
	/** The file browser next to the terminal: files of the login user (docs/files-browser.md). Absent: the files calls answer UNAVAILABLE. */
	files?: FilesService;
	/** "Open in VS Code": code-server on the machine of a terminal session; present with the feature `vscode` and `terminal`. */
	vscode?: VsCodeService;
	/** "VS Code" on saved servers: the switch per server. */
	vscodeServers?: VsCodeServers;
	/** The chat view of terminal sessions that run Claude Code (read-only live view); present with the feature `terminal`. */
	claudeView?: ClaudeViewService;
	/** The hook events of the neo plugin on the watched machines (the chat view's live status); present with the feature `terminal`. */
	claudeEvents?: EventHub;
	/** The mod sender of the chat view (inbox, send policy, bridge server, config writer); present with the feature `terminal`. */
	claudeBridge?: ClaudeBridgeServices;
	/** The tmux route of the chat view: types into the pane when the mod is not loaded; present with the feature `terminal` and a bridge. */
	claudeTmux?: TmuxSender;
	/** Answering Claude Code's dialogs from the chat view (arm records, the per-machine approval socket, the inbox); present with the feature `terminal`. */
	claudeApprovals?: ApprovalService;
	/** Which file service answers a call: the host's, or (with a terminal session) the machine's that session runs on. */
	machineFiles?: MachineFiles;
	/** The prepared downloads of zips (a list of names does not fit a link): see files/tickets.ts and `files.archivePrepare`. */
	archiveTickets?: Tickets<ArchiveTicketValue>;
	/** The Notes app: its store and change events; present with the feature `notes`. */
	notes?: NotesService;
	/** Settings > Updates: apt packages, automatic security updates, the image update policy; present with the feature `updates`. */
	updates?: UpdatesServices;
	/** Auto-update of stacks, VMs and the host on a schedule (Maintenance); present with the feature `updates`. */
	autoUpdate?: AutoUpdateService;
	/** neo's self-update by tarball upload (wave 2, lane UN); present with the feature `updates`. */
	neoUpdate?: NeoUpdateService;
	/** The Maintenance app: the overview of what is waiting on the host, in VMs, images and neo; present with the feature `updates`. */
	maintenance?: Maintenance;
	/** The Assistant: chats, the run slot, approvals and the watch stream; present with the feature `assistant`. */
	assistant?: AssistantService;
	/** The Activity app: saved history of what uses the host, the live view and the events timeline; present with the feature `activity`. */
	activity?: ActivityService;
	/** Activity of the second boxes; present with the feature `activity` where neod can run boxes. */
	boxActivity?: BoxActivity;
	/** The Network tab of the Activity app: who talks to what, from conntrack; present with the feature `activity`. */
	netflows?: NetflowsService;
	/** The connectivity monitor: targets, probes, outages; present with the feature `activity`. */
	connectivity?: ConnectivityParts;
	/** The speed test of the Activity app: the schedule, the runs, the latest numbers; present with the feature `activity`. */
	speedtest?: SpeedtestParts;
	/** The Network app's LAN devices: discovery rounds, presence, names, Wake-on-LAN; present with the feature `activity`. */
	lan?: LanParts;
	/** The boxes (second servers) this panel runs and the adding of one; present with the feature `settings`. */
	boxes?: BoxService;
	/** The saved ssh servers (Terminal > Servers); present with the feature `terminal`. */
	sshServers?: SshServerService;
	/** Claude Code on saved ssh servers: the switch per server, the listener and the state; present with the saved servers. */
	claudeServers?: ClaudeServers;
	/** The hardware check of a box (second box, phase 2); present with the feature `settings`. */
	hwcheck?: HwcheckService;
	/** The Processes tab of the Activity app (made on first use); needs the feature `activity` and the helper. */
	processes?: ProcessesService;
	/** The process overview: its sampler looks every few seconds for as long as the app runs; present with `activity`. */
	processOverview?: ProcessOverview;
	/** The `processes.top` reading of each session: a newer one ends the one that runs. Made on first use. */
	historyRuns?: LatestOnly;
	/** The Disk app: file systems, the scan job and its nightly schedule, the stored scans. */
	disk?: DiskParts;
	/** The health of the drives of every box (`disk.health`). */
	driveHealth?: DriveHealthService;
	/** Who reads and writes how much (Activity > Disk use): what was counted. */
	diskUse?: DiskUseService;
	/** neo Drop: the history, the devices, the uploads and the Drop folder. Always present in the app; tests may leave it out. */
	drop?: DropParts;
	/** TV versions for Jellyfin stacks: the scan, the queue and the moves; present with Docker. */
	media?: MediaService;
}

/** What the Drop routers and routes need (events, storage, uploads, items, devices, links). */
export interface DropParts {
	events: DropEvents;
	storage: DropStorage;
	uploads: DropUploads;
	items: DropItems;
	devices: DropDevices;
	cleanup: DropCleanup;
	links: DropLinks;
	rooms: DropRooms;
}

/** What the Disk app's router needs: the service, the scan store, the owner lookup and Home's items. */
export interface DiskParts {
	/** The data disks (`disk.data.*`). */
	data: DataDisks;
	/** Where Docker's images lie (`disk.docker.*`); only with Docker. */
	dockerStore?: DockerStore;
	service: DiskService;
	store: DiskStore;
	owners: Pick<OwnersByBox, "of">;
	attention: DiskAttention;
}

/** What `main` sets from the environment for the gateway; tests replace parts of it. */
export type GatewayOptions = Partial<
	Omit<
		GatewayDeps,
		"db" | "clock" | "caddy" | "units" | "addresses" | "panelPort"
	>
>;

/** How the job service runs jobs; `main` sets it from `NEO_HOST` and `NEO_JOBS_DIR`. */
export interface JobsConfig {
	root: string;
	mode: "in-process" | "runner";
	runner?: JobRunner;
	entry?: string[];
	pollMs?: number;
	/** Extra environment of a job process (a runner job does not see neo.env): `NEO_DB`, `NEO_SECRET_KEY`, `NEO_STACKS_*`. */
	env?: Record<string, string>;
}

export interface AppDeps {
	db: Db;
	/**
	 * Whether the NUC has a power button neo-power can read (`findPowerButton` over `/proc/bus/input/devices`; the power milestone
	 * provides it). Absent reads as no button: Settings then says to approve new devices with `sudo neo device approve <code>`.
	 */
	powerButton?: () => boolean;
	/**
	 * Whether a record of a system move is there (one `lstat`; the real host). While it is not, the drives are never read for Home: on a
	 * host with LVM that read reaches every block device and wakes a sleeping disk. Absent: read them (tests, the mock host).
	 */
	systemMoveRecord?: () => boolean;
	/** Replaces parts of the VM services, for tests. */
	services?: Partial<AppServices>;
	/** The mock host's stand-in for a machine's files (`files/mock.ts`); a real host reaches the machine over ssh. */
	machineFilesBuild?: BuildMachineFiles;
	/** Memory's folder (`NEO_MEMORY_DIR`). Absent: no Memory, whatever the features say. */
	/** `nasBind`: the NAS folder is reached through the root helper's bind (the real host). */
	memory?: {
		dir: string;
		nasBind?: boolean;
		/** The index process's socket. Absent (the mock host, tests): the index runs in this process, with a stand-in. */
		socket?: string;
		/** The store of the index that runs in this process. Absent: the plain one. */
		store?: import("./memory/index/store.js").StoreKind;
		/** Fetches the search model; absent: nothing is downloaded. */
		fetch?: typeof fetch;
		/** Facts are drawn by a stand-in that sends nothing (the mock host). */
		mockDraw?: boolean;
	};
	/** Defaults to in-process jobs in a temporary directory. */
	jobs?: JobsConfig;
	/** Where exports are kept and staged (`NEO_EXPORTS_DIR`, `NEO_STAGING_DIR`); default to temporary directories. */
	exports?: { dir: string; stagingDir: string };
	/** Free bytes of the NAS folder a VM backup is made in (default `statfs`); the mock host gives a fixed number, the disk of the machine running it is not its to judge. */
	backupFreeBytes?: (dir: string) => Promise<number>;
	/** Free bytes of the NAS folder a disk export is written to (default `statfs`); tests give a fixed number so the disk of the machine running them is not asked. */
	exportFreeBytes?: (dir: string) => number;
	/** The catch-up gate (`catchup.ts`): when each scheduler may start what neo missed while it was down. Absent: at once (tests). */
	catchUp?: CatchUpGate;
	/** Folder rules of the NAS pool (tests use a temporary root). */
	nas?: NasRules;
	/** Parts of the storage service that tests replace (the mount root, the timings). */
	storage?: Partial<Omit<StorageDeps, "db" | "helper" | "clock">>;
	/** Where ISO uploads are staged (`NEO_UPLOADS_DIR`); defaults to a temporary directory. */
	uploads?: { dir: string };
	/** Where the local Drop folder is (`NEO_DROP_DIR`, default `/var/lib/neo/drop`) and the state lock file that says it is encrypted. */
	drop?: {
		dir?: string;
		stateLockConf?: string;
		/**
		 * `true` (the real host): every Drop file operation goes to the confined `neo-drop-files` unit, which neo points at the Drop
		 * folders under `runDir` (`NEO_DROP_RUN_DIR`, default `/run/neo-drop`). Off (mock host, tests): the same file server runs
		 * inside neo, without the confinement.
		 */
		confined?: boolean;
		runDir?: string;
		/** The mock host: the folder its data disks are below, as it has no /srv/disks. */
		mockDisks?: string;
		/**
		 * The unix socket of the internal API the public service (neo-drop-public) talks to (`NEO_DROP_API_SOCKET`, mode 0660). Without
		 * it nothing listens: the mock host and the tests have no public service unless they start one.
		 */
		apiSocket?: string;
		/** The unix socket of neo-drop-public (`NEO_DROP_PUBLIC_SOCKET`, default /run/neo-drop-public.sock): where the tunnel sends the Drop hostname. */
		publicSocket?: string;
	};
	/** Where stacks live (`NEO_STACKS_ROOT`, `NEO_STACKS_STATE`) and the address plan; temporary directories by default. */
	stacks?: {
		projects: string;
		state: string;
		tmpDir?: string;
		directoryRoots?: string[];
		proxySubnet?: string;
		lanSubnet?: string;
		/** `NEO_DOCKER_POOL`: Docker's default address pool (ordinary stack networks). */
		dockerPool?: string;
		lanIp?: string;
	};
	/**
	 * The App Store: where the catalog checkout lives (`NEO_CATALOG_DIR`) and whether it is the mock host's. Given by `main`;
	 * without it (tests) nothing is fetched on its own and a refresh reads neo's test templates.
	 */
	catalog?: {
		/** Without it nothing is fetched on its own. */
		dir?: string;
		mock?: boolean;
		exec?: GitExec;
		/** The folder of this server's disk the wizard offers (default `/srv/data`, made by the installer); tests use a temporary one. */
		localRoot?: string;
	};
	/** Git sources of stacks (3.4). Tests replace the git, ssh-keyscan and DNS seams; `main` sets the ingress listener. */
	git?: {
		/** The tunnel ingress listener (`NEO_TUNNEL_INGRESS_PORT`); without it no webhook is served. */
		ingress?: { port: number; host?: string };
		/** `NEO_GIT_POLL_SECONDS` (tests only): every poll interval is this long. */
		pollSeconds?: number;
		tmpDir?: string;
		/** The public hostname of `/hooks/*` (3.11/3.12). */
		hooksHostname?: () => string | null;
		source?: Partial<Pick<GitSourceDeps, "exec" | "scan" | "pin">>;
	};
	auth: Auth;
	host: HostDrivers;
	/** The file service (main builds it over ssh or, on the mock host, over a folder; tests build theirs). */
	files?: FilesService;
	/** The AES key that seals the vault's private keys (`NEO_SECRET_KEY`). Without it the key procedures answer UNAVAILABLE. */
	dataKey?: Buffer;
	/** Defaults to a sampler over `host.metrics`, started and stopped with the app. */
	metrics?: MetricsService;
	/** The gateway's environment (issuer, token file, Cloudflare API); the defaults are production's. */
	gateway?: GatewayOptions;
	/** `NEO_APP_LOGIN_SOCKET`: the socket of the sign-in host (feature `app-login`); without it none is started. */
	appLogin?: { socket: string };
	/** Sign in from outside (`app-login.provider`). */
	signIn?: {
		/** The socket neo-signin-public asks; without one nothing listens. */
		apiSocket?: string;
		/** neo-signin-public's own socket, where the tunnel sends the public name (default /run/neo-signin-public.sock). */
		publicSocket?: string;
		/** The public name the sign-in is published under; null or absent: none yet, and the public part serves nothing. */
		hostname?: () => string | null;
	};
	/** The Desktop view: the service-auth listener Caddy asks for every request of a desktop-only app, and test seams. */
	desktop?: {
		/** `NEO_SVC_AUTH_SOCKET`; without it no listener is started (tests call the service directly). */
		svcAuth?: { socket: string };
		/** `NEO_WALLPAPER_DIR`: where the custom wallpaper is kept (0700). A temporary folder by default. */
		wallpaperDir?: string;
		/** `NEO_ICONS_DIR`: where the apps' own icons are kept between runs (0700). Memory only by default. */
		iconsDir?: string;
		/** Replaces the dial that looks for the apps' icons (tests, the mock host). */
		iconGet?: import("./desktop/icon-resolve.js").UpstreamGet;
		/** Replaces the dial of the frame probe. */
		probeGet?: import("./desktop/frame-probe.js").ProbeDeps["get"];
		/** Replaces `dns.promises.resolve4` for custom app names. */
		resolve4?: (name: string) => Promise<string[]>;
	};
	/** Cloudflare publishing (3.11, 3.12): the Access JWKS override (tests), Caddy's tunnel server port. */
	cloudflare?: {
		/** `NEO_CLOUDFLARE_ACCESS_CERTS`; `main` passes it only when `NEO_CLOUDFLARE_API` is not Cloudflare's own. */
		accessCerts?: string;
		/** The cloudflared unit's token file, log file and metrics address (3.12); temporary files by default. */
		tunnel?: { tokenFile?: string; logFile?: string; metrics?: string };
		caddyPort?: number;
		fetch?: typeof fetch;
		sleep?: (ms: number) => Promise<void>;
		/** How often the reconcile loop runs (tests). */
		reconcileMs?: number;
	};
	/** Where the DNS configuration is written, and the resolvers Verify asks; the defaults are production's. */
	dns?: Partial<
		Pick<
			DnsDeps,
			"dir" | "queryA" | "publicResolver" | "tailscaleResolver" | "reconcileMs"
		>
	>;
	config: AppConfig;
	clock: () => number;
	/** Parts of the terminal wiring that tests replace. */
	terminal?: {
		/** Defaults to a registry over `host.terminal`, started and stopped with the app. */
		registry?: TerminalRegistry;
		/** The TCP peer of an upgrade, for the transport rule. */
		peerAddress?: (request: IncomingMessage) => string | undefined;
		/** How often an open terminal socket re-checks its session. */
		revalidateMs?: number;
		/** How long a client of a silent saved server runs before the server is asked again. */
		silentAskMs?: number;
	};
	/** The connectivity monitor: the mock host answers its probes itself; tests replace the probe and the timer. */
	connectivity?: ConnectivityOptions;
	/** The speed test: the mock host runs a fake test and sends nothing; tests replace the engine and the timer. */
	speedtest?: SpeedtestOptions;
	/** The LAN module: the real host resolves names and pings; tests replace the timers and the lookups. */
	lan?: LanOptions;
	/** Boxes: where the packed release is, where the keys of the ssh transports are written, and a stand-in for ssh (tests, the mock box). */
	boxes?: BoxesOptions;
	/**
	 * For the e2e specs on the mock host only (`main` sets it from `NEO_GEOIP_DIR` and `NEO_NETFLOWS_LEARNING_MS` when
	 * `NEO_HOST=mock`): a folder with test GeoIP databases, and a learning period of seconds. A real host ignores both.
	 */
	netflowsTest?: { geoipDir?: string; learningMs?: number };
	/** Parts of the Notes sync wiring that tests replace. */
	notes?: {
		/** `NEO_NOTES_DIR`: where attachments and the JSON backup go when no NAS share is chosen. Absent: nowhere. */
		dir?: string;
		limits?: Partial<import("@neo/shared").NotesLimits>;
		/** How often an open notes socket re-checks its session and page. */
		revalidateMs?: number;
		/** How often an open notes socket is pinged. */
		pingMs?: number;
	};
	/** neo's self-update (wave 2, lane UN): where its files are and whether it may run (real host only). */
	neoUpdate?: NeoUpdateOptions;
	/** The Assistant: where its files go, and the seams tests replace (the fake Anthropic, the timings). */
	assistant?: AssistantOptions;
	/** Parts of the machine terminal access that tests replace (the real ones run ssh under a pty). */
	terminalAccess?: {
		spawnPty?: SpawnTextPty;
		tmuxConf?: () => Promise<string>;
		timeoutMs?: number;
	};
	/** Parts of the console wiring that tests replace (the peer comes from `terminal.peerAddress`). */
	console?: {
		/** How often an open console socket re-checks its session. */
		revalidateMs?: number;
		/** WebSocket ping interval, and how long without a pong ends the socket. */
		pingMs?: number;
		pongTimeoutMs?: number;
		/** Replaces the driver's screenshot rate limit window. */
		screenshotMinIntervalMs?: number;
	};
	/**
	 * Ends the process (`network.gateway.lock` exits with 75 so systemd starts it again on the loopback bind). main passes
	 * a graceful one; the default is `process.exit`. Tests replace it.
	 */
	exit?: (code: number) => void;
	/** Fastify request logging (never headers, bodies or query strings). Off by default, on in main; a `stream` is for tests. */
	logger?: boolean | { stream: { write(line: string): void } };
}

export interface Context {
	deps: AppDeps;
	csrf: Csrf;
	metrics: MetricsService;
	terminal: TerminalRegistry;
	services: AppServices;
	/** The session of the request's cookie; for a WebSocket, of its upgrade request. */
	session: Session | null;
	/**
	 * Asked only when `session` is null although the request carried a cookie: whether the cookie names a live session of another
	 * network (the answer is then "Sign in again: you are on Tailscale now."). Absent on in-process contexts.
	 */
	otherNetwork?: () => boolean;
	ip: string;
	/**
	 * Where the request comes from (LAN, Tailscale, the Internet), judged on `ip` and `ingress` (`access/network.ts`). It is next
	 * to `ip` on every context, including the ones the Assistant and API tokens call the routers with; the access policy reads it.
	 */
	network: Network;
	/** The same question asked again, for something that stays open. Absent on in-process contexts. */
	networkNow?: () => Network;
	/** The address of the TCP peer, never read from a header: what the transport rule judges. */
	peer: string | undefined;
	/** The request's `X-Forwarded-Proto`; `transportAllowed` honours it from a loopback peer only. */
	forwardedProto: string | string[] | undefined;
	/** The request's `Origin`. */
	origin: string | undefined;
	/** The request's `X-Neo-Listener` (Caddy sets it itself; it counts for nothing from another peer). */
	listener: string | string[] | undefined;
	/** The socket that accepted the request (3.12): `tunnel` only for a request the ingress listener's Access gate passed. */
	ingress: "main" | "tunnel";
	gatePassed: boolean;
	/** The origins and Host names the panel answers to, and the transport mode (S7, S8). */
	policy: PanelPolicy;
	/** Audits a refused call (throttled per address and reason). */
	refusal: RefusalAudit;
	/** The same for the VM console (`console.refused <reason>`). */
	consoleRefusal: RefusalAudit;
	userAgent: string | undefined;
	csrfHeader: string | undefined;
	/**
	 * The request's `Cookie` header. Only the Assistant reads it: a run that outlives the request looks its session up again from it
	 * (a context built by hand, in a test, may leave it out).
	 */
	cookie?: string;
	/**
	 * Set only on the context a tool of the Assistant calls the routers with (in-process, never on a request): the rows the routers
	 * audit then carry the actor `assistant` and this chat (`auditActor`, spec 3 and 7).
	 */
	assistant?: { chatId: string };
	/**
	 * Set only on the context of an API token call (`tokenContext`, in-process, never on a request of the panel): the session is a
	 * token session and the rows the routers audit say `token:<name>`.
	 */
	apiToken?: { id: string; name: string };
	/** Whether this request's session cookie is the Secure `__Host-` one. */
	secureCookie: boolean;
	/** `overPlainHttp` of this request: the page's address and the client's. */
	plainHttp?: boolean;
	/** Bytes written to this request's WebSocket that the peer has not taken yet; absent on a plain HTTP request. */
	backlog?: () => number;
	/** Throws unless this is a plain HTTP request: a WebSocket has no response headers to set a cookie on. */
	requireHttp(): void;
	setCookie(value: string): void;
}

/** Runs for every HTTP request and once per WebSocket connection. The session cookie is the only thing a procedure trusts. */
export function contextFor(
	deps: AppDeps,
	csrf: Csrf,
	metrics: MetricsService,
	terminal: TerminalRegistry,
	refusal: RefusalAudit,
	services: AppServices,
	consoleRefusal: RefusalAudit,
	policy: PanelPolicy,
	access: Pick<AccessService, "classify">,
	/** Only the mock host passes this (e2e): a network named by the request itself. The real server leaves it out and ignores the header. */
	forceNetwork?: (headers: IncomingHttpHeaders) => Network | undefined,
) {
	return ({ req, res }: CreateFastifyContextOptions): Context => {
		const {
			cookie,
			"user-agent": userAgent,
			"x-neo-csrf": header,
			origin,
		} = req.headers;
		// On a WebSocket `res` is the socket: there are no headers to set.
		const reply = "header" in res ? res : undefined;
		const rawRequest = "raw" in req ? req.raw : req;
		const peer =
			deps.terminal?.peerAddress?.(rawRequest) ?? req.socket.remoteAddress;
		const ip = policy.clientIp(req, peer);
		const ingress = ingressOf(rawRequest);
		const httpReply = () => {
			if (!reply) {
				throw new NeoError("INVALID", "This call needs a plain HTTP request");
			}
			return reply;
		};
		// A session only counts on the network it was made on, so the network comes first.
		const network = forceNetwork?.(req.headers) ?? access.classify(ip, ingress);
		return {
			deps,
			csrf,
			metrics,
			terminal,
			services,
			session: cookie ? deps.auth.validate(cookie, network) : null,
			otherNetwork: () =>
				cookie ? deps.auth.otherNetwork(cookie, network) : false,
			// Behind the gateway the client is Caddy's `X-Forwarded-For`, not the loopback peer (see `clientIpOf`).
			ip,
			network,
			networkNow: () =>
				forceNetwork?.(req.headers) ?? access.classify(ip, ingress),
			peer,
			forwardedProto: req.headers["x-forwarded-proto"],
			origin,
			listener: req.headers["x-neo-listener"],
			ingress,
			gatePassed: tunnelGateOf(rawRequest) !== null,
			policy,
			refusal,
			consoleRefusal,
			userAgent,
			csrfHeader: typeof header === "string" ? header : undefined,
			cookie,
			secureCookie: useSecureCookie(
				deps.config.cookieSecure,
				policy.allowedOrigins(),
				origin,
			),
			plainHttp: overPlainHttp(origin, ip),
			...("bufferedAmount" in res
				? { backlog: () => (res as { bufferedAmount: number }).bufferedAmount }
				: {}),
			requireHttp: () => void httpReply(),
			setCookie: (value) => void httpReply().header("set-cookie", value),
		};
	};
}

/** What `main` and the tests give the boxes module (see `boxes/wire.ts`). */
export interface BoxesOptions {
	/** `NEO_PACKAGES_DIR`; default `/opt/neo/packages`. */
	packagesDir?: string;
	/** Where the keys of the ssh transports live while they are in use; default a temporary folder. */
	tmpDir?: string;
	/** The release this server runs; default read from `<release>/VERSION`, else `config.version`. */
	release?: string;
	/** Another way to reach a box than ssh (the mock box runs the agent as a local child process). */
	transportFor?: import("./boxes/service.js").BoxServiceDeps["transportFor"];
	/** Dev mode (`NEO_MOCK_BOX=1`): one mock box whose agent runs as a child process with this entry, no ssh. */
	mock?: { entry: string; stackProjects?: string; offline?: boolean };
	/** Waits and timers (tests). */
	timing?: import("./boxes/service.js").BoxServiceDeps["timing"];
	/** The update of a box to this server's release (tests): another source of the signed build, shorter waits. */
	update?: Partial<
		NonNullable<import("./boxes/service.js").BoxServiceDeps["update"]>
	>;
}
