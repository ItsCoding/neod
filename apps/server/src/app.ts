import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { access, readdir, rm } from "node:fs/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finished } from "node:stream";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import {
	type ContainerRecord,
	createMockVmApt,
	helperOn,
	linkGuest,
	type MockRemote,
	parseDomainXml,
	scanOnBox,
	vmOn,
} from "@neo/host";
import {
	type BoxCredentials,
	type BoxId,
	type BoxView,
	FILES,
	type GatewayNames,
	internalUrl,
	isServerTarget,
	type Machine,
	type MachinesEvent,
	MOUNT_ROOT,
	type MountName,
	NEO_UPDATE_PATHS,
	NeoError,
	type OpsServiceId,
	OTHER_NETWORK,
	panelHost,
	panelOrigin,
	type StackName,
	zoneOf,
} from "@neo/shared";
import type { TRPCError } from "@trpc/server";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import fastify, {
	type FastifyError,
	type FastifyInstance,
	type FastifyRequest,
} from "fastify";
import { devProofOf, terminalAppOf } from "./access/container-risk.js";
import { type AccessCtx, checkAccess, levelsOn } from "./access/enforce.js";
import { createFollow } from "./access/follow.js";
import {
	appOfRoute,
	isTerminalSessionRoute,
	kindOfRoute,
} from "./access/map.js";
import { MOCK_NETWORK_HEADER, mockNetworkOf } from "./access/mock-network.js";
import type { NetworkOfRequest } from "./access/network.js";
import { type AppId, readPolicy } from "./access/policy.js";
import { mayOpenRoute, vscodeToCut } from "./access/route-access.js";
import { createAccessService } from "./access/service.js";
import { BoxForgetter } from "./activity/box-forget.js";
import { BoxActivity } from "./activity/boxes.js";
import {
	createHistoryKeeper,
	createProcessOverview,
} from "./activity/procs/wiring.js";
import { createActivity } from "./activity/wiring.js";
import { tokenAttention } from "./api-tokens/attention.js";
import { createTokenService } from "./api-tokens/service.js";
import {
	assistantLive,
	createAssistantAccess,
	judgeStack,
} from "./app-login/assistant-access.js";
import {
	appLoginAttention,
	assistantAttention,
	createRefusalCount,
	signInAttention,
} from "./app-login/attention.js";
import { storedClient } from "./app-login/clients.js";
import { applyGone, goneFileOf } from "./app-login/gone.js";
import { createGuestSessions } from "./app-login/guest-sessions.js";
import { createPassKeys } from "./app-login/keys.js";
import { loginMethodAttention } from "./app-login/public/cf-method.js";
import { createOidcClients } from "./app-login/public/clients.js";
import {
	createSignInDoor,
	SIGNIN_PUBLIC_SOCKET,
} from "./app-login/public/internal-api.js";
import { createProviderKeys } from "./app-login/public/keys.js";
import { createSignInLog } from "./app-login/public/log.js";
import { createPublicPasskeys } from "./app-login/public/passkeys.js";
import { createRecords } from "./app-login/public/records.js";
import { publicRouteIdAt } from "./app-login/public-names.js";
import { createAppLogin } from "./app-login/wiring.js";
import { startIdleSweep } from "./apps/idle.js";
import { createAppOffload, startOffloadSweep } from "./apps/offload.js";
import { createAppService } from "./apps/service.js";
import {
	assertLocalFolder,
	createAppsSettings,
	probeAppFolder,
} from "./apps/settings.js";
import { keyFromSecrets } from "./assistant/runner.js";
import { readAssistantSettings } from "./assistant/settings.js";
import { createUsage } from "./assistant/usage.js";
import { createAssistant } from "./assistant/wiring.js";
import type { AttentionSource } from "./attention.js";
import { signInEvents } from "./auth/attention.js";
import { writeAudit } from "./auth/audit.js";
import { rpIdOf } from "./auth/passkeys.js";
import { RateLimiter } from "./auth/ratelimit.js";
import { type Session, withoutPlainCookies } from "./auth/sessions.js";
import { safetyBackups } from "./autoupdate/vm-safety-backups.js";
import { createAutoUpdate } from "./autoupdate/wiring.js";
import { logBackgroundFailure } from "./background-failure.js";
import { attachBrowse } from "./backups/browse/index.js";
import { bindRootsOf } from "./backups/docker/job-deps.js";
import {
	FakeRestic,
	IMAGE as MOCK_RESTIC_IMAGE,
} from "./backups/docker/mock-restic.js";
import { DockerBackupService } from "./backups/docker/service.js";
import { jobRunningOf, sweepResticContainers } from "./backups/docker/sweep.js";
import { registerBackupDownloadRoute } from "./backups/download-route.js";
import { FakeDatabases } from "./backups/dumps/mock-databases.js";
import { localDumpTransport } from "./backups/dumps/transport.js";
import { BackupService } from "./backups/engine.js";
import { createAnnouncer } from "./backups/icloud/announce.js";
import { stackOpsOf } from "./backups/icloud/move.js";
import { keptWorkerImages } from "./backups/icloud/pinned.js";
import { wireICloud } from "./backups/icloud/wiring.js";
import { attachItemsNotify } from "./backups/items/notify.js";
import { wireBackupItems } from "./backups/items/wiring.js";
import { attachNeoSelfBackup } from "./backups/neo-self/index.js";
import { BackupScheduler, dueSoonUser } from "./backups/scheduler.js";
import { wireBackupServers } from "./backups/servers/wiring.js";
import { promisedSpace } from "./backups/space.js";
import { takeoutAttention } from "./backups/takeout/attention.js";
import { registerTakeoutCsvRoute } from "./backups/takeout/csv-route.js";
import { wireTakeout } from "./backups/takeout/wiring.js";
import { hostZone } from "./backups/time.js";
import type { VmResticPort } from "./backups/vm-restic.js";
import { BoxLeftovers } from "./boxes/leftovers.js";
import { isBoxSetupPostPath, registerBoxSetupRoutes } from "./boxes/routes.js";
import { BoxStore } from "./boxes/store.js";
import { BoxTerminalTargets, TerminalResolvers } from "./boxes/terminal.js";
import { createBoxes } from "./boxes/wire.js";
import {
	activeSources,
	checkoutIcons,
	fetchCoolify,
	fetchSource,
	pruneIcons,
} from "./catalog/fetch.js";
import { registerCatalogIconRoute } from "./catalog/icon-route.js";
import { mockReadmeTransport } from "./catalog/readme/mock.js";
import { registerReadmeImageRoute } from "./catalog/readme/route.js";
import { ReadmeService } from "./catalog/readme/service.js";
import { type CatalogDeps, CatalogService } from "./catalog/service.js";
import { readRemoteLabels } from "./changelogs/images.js";
import { readAuditKey } from "./claude-view/approval/audit-key.js";
import { ApprovalService } from "./claude-view/approval/service.js";
import { holdLinksWhileOpen } from "./claude-view/bridge/links.js";
import { createClaudeBridge } from "./claude-view/bridge/services.js";
import { EventHub } from "./claude-view/events.js";
import { ClaudeNotifier, type Observation } from "./claude-view/notifier.js";
import { NotifyLoop } from "./claude-view/notify-loop.js";
import { routeClaudeDriver, routeClaudeEvents } from "./claude-view/routed.js";
import { ClaudeServers } from "./claude-view/servers.js";
import { ClaudeViewService } from "./claude-view/service.js";
import { TmuxSender } from "./claude-view/tmux-sender.js";
import { CLOUDFLARE_API } from "./cloudflare/client.js";
import { Cloudflared } from "./cloudflare/cloudflared.js";
import { CloudflareService } from "./cloudflare/service.js";
import { activityEventSink } from "./connectivity/events.js";
import { createConnectivity } from "./connectivity/wire.js";
import { registerConsoleScreenshot } from "./console/screenshot.js";
import { ConsoleTickets } from "./console/tickets.js";
import { registerConsoleWs } from "./console/ws.js";
import {
	type AppDeps,
	type AppServices,
	contextFor,
	type JobsConfig,
} from "./context.js";
import { createCsrf, isAllowedOrigin } from "./csrf.js";
import { owner } from "./db/schema.js";
import { AppTargets, disabledAppAttention } from "./desktop/app-target.js";
import { DesktopApps } from "./desktop/apps.js";
import { ServiceGrants } from "./desktop/grants.js";
import { iconLabelOf } from "./desktop/icon-label.js";
import { registerIconRoute } from "./desktop/icon-route.js";
import { createServiceAuthApp, listenOnSocket } from "./desktop/listener.js";
import { customWallpaperOf, readDesktopPrefs } from "./desktop/prefs.js";
import { DesktopServices, stackOwnerRun } from "./desktop/service.js";
import {
	registerWallpaperRoutes,
	WallpaperStore,
} from "./desktop/wallpaper.js";
import {
	dataDiskAttention,
	dataDiskKeyAttention,
} from "./disk/data-disks/attention.js";
import { dropAway, dropDiskUse, dropOnDisks } from "./disk/data-disks/drop.js";
import { createBlockGate } from "./disk/data-disks/gate.js";
import { leftBehind } from "./disk/data-disks/going-back.js";
import type { DataDisks, DiskUser } from "./disk/data-disks/service.js";
import { DataDiskStore } from "./disk/data-disks/store.js";
import { promisedByDataMoves } from "./disk/data-move-rooms.js";
import type { DockerStore } from "./disk/docker-store/service.js";
import { createDockerStore } from "./disk/docker-store/wiring.js";
import { createDriveHealth } from "./disk/health/wire.js";
import { attachDiskNotify } from "./disk/notify.js";
import { SystemMoveWatch } from "./disk/system-move.js";
import { createDisk } from "./disk/wiring.js";
import { createDiskUse } from "./diskuse/wiring.js";
import { Dns } from "./dns/service.js";
import { imageProjectFiles } from "./docker/image-projects/files.js";
import { ImageProjectService } from "./docker/image-projects/service.js";
import { registerLogsDownload } from "./docker/logs-route.js";
import { mockRegistryRemote } from "./docker/mock-registry.js";
import { Registries, registryLogins } from "./docker/registries.js";
import { DockerServices } from "./docker/services.js";
import { registerStackIconRoute } from "./docker/stack-icon-route.js";
import {
	StackIcons,
	storeIconSource,
	webIconSource,
	wireStackIcons,
} from "./docker/stack-icons.js";
import { folderVolumes } from "./docker/volume-places.js";
import { registerVolumeFileRoute } from "./docker/volume-route.js";
import { createDownloadedNotice } from "./drop/downloaded-notice.js";
import { FILES_UNIT } from "./drop/files/target.js";
import { DROP_INBOX_PATH, registerDropInbox } from "./drop/inbox.js";
import { createInternalApi, listenDropSocket } from "./drop/internal-api.js";
import { DROP_PUBLIC_SOCKET } from "./drop/internal-protocol.js";
import { registerDropRoutes } from "./drop/owner-routes.js";
import { createDrop } from "./drop/wiring.js";
import { MachineFiles } from "./files/machines.js";
import { shareStates, silentFolders } from "./files/places.js";
import {
	type ArchiveTicketValue,
	registerFilesRoutes,
} from "./files/routes.js";
import { ServerFiles } from "./files/servers.js";
import { Tickets } from "./files/tickets.js";
import { TUNNEL_DEFAULT_PORT } from "./gateway/caddy-config.js";
import { Gateway } from "./gateway/service.js";
import { DeployKeys } from "./git/deploy-key.js";
import { spawnGit } from "./git/git.js";
import { mockGitCompose, mockGitSource } from "./git/mock.js";
import { GitPoller } from "./git/poller.js";
import { GitStacks } from "./git/service.js";
import { GitSource } from "./git/source.js";
import { headerLimit, PANEL_COOKIES } from "./header-limit.js";
import {
	cutSources,
	holdJobs,
	RestartGate,
	workSources,
} from "./host-settings/gate.js";
import { BoxExpectations } from "./hostops/expect.js";
import { quietHostLogReads } from "./hostops/request-log.js";
import { wantedHere } from "./hostops/wanted.js";
import { createHostOps } from "./hostops/wire.js";
import type { HwcheckService } from "./hwcheck/service.js";
import {
	createHwcheck,
	HWCHECK_BUSY_TEXT,
	holdsThisBox,
	hwcheckJobGuard,
	scheduleGate,
} from "./hwcheck/wire.js";
import { recordAfterJob } from "./images/records.js";
import { createIngressApp } from "./ingress/app.js";
import { ingressOf } from "./ingress/mark.js";
import { NasService } from "./iso/nas.js";
import { registerIsoUpload } from "./iso/route.js";
import { UploadStore } from "./iso/upload.js";
import { enabledJobKinds } from "./jobs/kinds/index.js";
import { createDiskMoveJob } from "./jobs/kinds/machine-disk-move.js";
import { RemoteJobs } from "./jobs/remote-jobs.js";
import { type JobImpl, JobService } from "./jobs/service.js";
import { createLan } from "./lan/wire.js";
import { LookStore } from "./look/store.js";
import { restoreCreateClaims } from "./machines/create-claims.js";
import { DiskMoves } from "./machines/disk-move.js";
import { MachineEventLog } from "./machines/event-log.js";
import { registerExportDownload } from "./machines/exports.js";
import { keepFirmware } from "./machines/firmware-kept.js";
import { FirstStarts } from "./machines/first-start.js";
import { FreedMemory, heldElsewhere } from "./machines/freed-memory.js";
import { createDiskGuard, permissiveGuard } from "./machines/guard.js";
import { imagesAfterJob } from "./machines/image-copies.js";
import { createMoves, type Moves } from "./machines/move-wiring.js";
import { diskWorkOf, MachinePlaces } from "./machines/places.js";
import { DiskRooms } from "./machines/rooms.js";
import { MachineRuntime } from "./machines/runtime.js";
import { MachineService } from "./machines/service.js";
import { readStorageSettings } from "./machines/storage-settings.js";
import { TerminalAccessService } from "./machines/terminal-access.js";
import { thisBoxOnly } from "./machines/this-box.js";
import { VmMetricsService } from "./machines/vm-metrics.js";
import {
	machineUpstreamCheck,
	WebAddressService,
} from "./machines/web-address.js";
import { createMaintenance, type Maintenance } from "./maintenance/wiring.js";
import { MCP_PATH, registerMcpRoute } from "./mcp/route.js";
import { createMedia } from "./media/wiring.js";
import { conversationsForBackup } from "./memory/backup-source.js";
import { createMockDrawModel } from "./memory/draw/mock.js";
import { readDrawSettings } from "./memory/draw/settings.js";
import { registerMemoryExport } from "./memory/export.js";
import { registerMemoryImport } from "./memory/import/route.js";
import { inProcessIndex } from "./memory/index/mock.js";
import { socketTransport } from "./memory/index/transport.js";
import { memoryDirs } from "./memory/location.js";
import { createMemoryNasBind } from "./memory/nas-bind.js";
import { isMemoryDevicePath } from "./memory/route.js";
import { registerMemory, wireMemory } from "./memory/wiring.js";
import { MetricsService } from "./metrics/service.js";
import { createNetflows } from "./netflows/wiring.js";
import { registerNotesFiles } from "./notes/attachments-route.js";
import { notesBackupAttention } from "./notes/attention.js";
import { createNotesBindControl } from "./notes/bind.js";
import { createNoteDatabases } from "./notes/databases.js";
import { createReminders } from "./notes/db-reminders.js";
import {
	createNotesEvents,
	type NotesLive,
	type NotesService,
} from "./notes/events.js";
import { createMentionIndex } from "./notes/mentions.js";
import {
	createNoteContentSource,
	createNoteTreeReader,
} from "./notes/readers.js";
import { createNotesFilesService } from "./notes/status.js";
import {
	notesShareUser,
	procNotesBind,
	readNotesStorageSettings,
} from "./notes/storage.js";
import { createNotesStore } from "./notes/store.js";
import { registerNotesSync } from "./notes/sync.js";
import { createNoteVersions } from "./notes/versions.js";
import {
	followNotes,
	rebindWhenMounted,
	startSweeper,
	stopBackup,
} from "./notes/wiring.js";
import { createNotify } from "./notify/wiring.js";
import { createPanelPolicy, registerOriginSource } from "./panel-policy.js";
import {
	REBOOT_NOTE,
	rebootBlocker,
	rebootBlockerFromStatus,
	rebootNotes,
	rebootNotesFromStatus,
} from "./preboot-host/guard.js";
import { prebootLockoutCheck } from "./preboot-host/lockout.js";
import { exposuresOf } from "./publishing/routes.js";
import { Publishing } from "./publishing/service.js";
import { retrying } from "./retrying.js";
import { healthStatus } from "./routers/health.js";
import { appRouter } from "./routers/index.js";
import { SecretStore } from "./secrets/store.js";
import { readAlsoAt } from "./settings/also-at.js";
import { readDropSettings } from "./settings/drop.js";
import { SLEEP_PATHS, StackSleep } from "./sleep/service.js";
import { createSpeedtest } from "./speedtest/wire.js";
import type { ServerTerminalTargets } from "./ssh-servers/targets.js";
import { VsCodeSwitches } from "./ssh-servers/vscode-switch.js";
import { wireSshServers } from "./ssh-servers/wiring.js";
import { isElsewhere, type StackBoxes } from "./stacks/boxes.js";
import { DATA_LABEL } from "./stacks/data/copier.js";
import { dataPathsFor } from "./stacks/data/placing.js";
import { createStackData } from "./stacks/data/wire.js";
import { HomeBinds } from "./stacks/home-binds.js";
import {
	LanSubnets,
	ProxyIpam,
	releaseAddressesOnDelete,
} from "./stacks/ipam.js";
import { composeViewOf, StackMounts } from "./stacks/mounts.js";
import { createNasGate, type NasStorage, nfsVolumeSpec } from "./stacks/nas.js";
import { countContainers, NasWanted, NasWatch } from "./stacks/nas-watch.js";
import { policyFrom } from "./stacks/risk.js";
import { finishedOneShot, StackService } from "./stacks/service.js";
import { StorageGates } from "./stacks/storage-gate.js";
import type { StackRow } from "./stacks/store.js";
import { WallNotice } from "./stacks/wall-notice.js";
import { WALL_REPORT } from "./stacks/wall-report.js";
import { waitAMoment } from "./start-wait.js";
import { runStartup } from "./startup.js";
import { UNLOCK_DNS_DIR } from "./statelock/config.js";
import {
	headerPendingPath,
	listHeaderBackups,
} from "./statelock/header-list.js";
import { HeaderBackupWatch } from "./statelock/header-watch.js";
import { LockoutWatch } from "./statelock/lockout.js";
import { UnlockTlsSync } from "./statelock/unlock-tls.js";
import { HomeTargets } from "./storage/home-targets.js";
import { readLayout } from "./storage/layout.js";
import { StorageService } from "./storage/service.js";
import { diskExportUser } from "./storage/users.js";
import { machinePaths, type WhereDeps } from "./storage/where.js";
import { PasteService } from "./terminal/paste.js";
import { registerTerminalPaste } from "./terminal/paste-route.js";
import { TerminalRegistry } from "./terminal/registry.js";
import { readTerminalSettings } from "./terminal/settings.js";
import { TerminalTargets } from "./terminal/targets.js";
import {
	isLoopback,
	isTunnelListener,
	MAX_FRAME,
	unmapAddress,
} from "./terminal/transport.js";
import { createRefusalAudit, registerTerminalWs } from "./terminal/ws.js";
import { createNeoUpdateService } from "./updates/neo-wiring.js";
import { registerNeoUpdateUpload } from "./updates/route.js";
import { createUpdates } from "./updates/wiring.js";
import { updateTerminalAccess } from "./vault/enrol.js";
import { createSshIdentity } from "./vault/identity.js";
import { listKeys } from "./vault/keys.js";
import { VsCodeServers } from "./vscode/servers.js";
import { type VsCodeMachine, VsCodeService } from "./vscode/service.js";
import { readVsCodeSettings } from "./vscode/settings.js";

// Everything comes from this origin. 'unsafe-inline' is for styles only (React and Tailwind write style attributes);
// no inline script and no eval. `connect-src 'self'` covers the same-origin WebSocket.
// Once the gateway has names, the panel may frame the apps of its own zone (and nothing else): `frame-src
// https://*.<sub>.<base>`. The wildcard is limited to neo's zone (neo controls its DNS and certificate), so an app added
// after the page loaded can be framed without a reload; the browser refuses every other frame, which is what keeps an
// external site out of a window even if the client's URL classifier has a bug. `frame-ancestors 'none'` stays: nothing
// ever frames the panel.
export function contentSecurityPolicy(zone: string | null): string {
	return [
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self'",
		"connect-src 'self'",
		...(zone ? [`frame-src https://*.${zone}`] : []),
		"object-src 'none'",
		"base-uri 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
	].join("; ");
}

declare module "fastify" {
	interface FastifyInstance {
		/** The server-side editor of open Notes pages; undefined while the Notes feature is off. */
		notesLive: NotesLive | undefined;
		/** The walks over the job folders that the server makes once at its start (`startup.ts`); `main.ts` calls it after `listen`. */
		runStartup: () => void;
	}
}

/** The policy while the gateway has no names. */
export const CONTENT_SECURITY_POLICY = contentSecurityPolicy(null);

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Memory's search index: a process of its own behind a socket, or without one in this process. */
function memoryIndexOf({ memory, clock }: AppDeps) {
	if (!memory?.dir) return {};
	return memory.socket
		? {
				index: { transport: socketTransport(memory.socket) },
				fetch: memory.fetch,
			}
		: {
				index: {
					transport: inProcessIndex(
						memoryDirs(memory.dir).index,
						clock,
						memory.store,
					),
				},
			};
}

/** The routes are registered; the caller listens (or injects). */
export async function createApp(deps: AppDeps): Promise<FastifyInstance> {
	const { config } = deps;
	const csrf = createCsrf(deps.db, deps.clock());
	// The network access policy at run time: the classifier of a request's network (the LAN's own network is
	// read from the host when the app is ready, again when the gateway changes and every minute).
	const accessService =
		deps.services?.access ??
		createAccessService({
			db: deps.db,
			clock: deps.clock,
			addresses: deps.host.addresses,
		});
	// What stays open follows the policy: sockets, subscriptions, answers on their way and what was handed out for an app.
	const follow = createFollow({
		db: deps.db,
		reload: () => accessService.reloadPolicy(),
		onError: (error) =>
			app.log.error(
				{ name: error instanceof Error ? error.name : "unknown" },
				"following the access policy failed",
			),
	});
	// forceCloseConnections: closing the server also closes open WebSockets.
	const app = fastify({
		logger: deps.logger
			? {
					// The setup link carries its token in the query: log the path only.
					serializers: {
						req: (request: FastifyRequest) => ({
							method: request.method,
							url: request.url.split("?")[0],
							remoteAddress: request.ip,
						}),
					},
					redact: ["req.headers.authorization", "req.headers.cookie"],
					...(deps.logger === true ? {} : deps.logger),
				}
			: false,
		logController: quietHostLogReads(),
		forceCloseConnections: true,
		// A foreign domain may have a name of 200 non-ASCII characters; encoded in a path it is far over the default 100.
		routerOptions: { maxParamLength: 4096 },
		// the larger limit and its page come with sign-in to apps
		...(config.features.includes("app-login")
			? headerLimit(PANEL_COOKIES)
			: {}),
	});
	// A restore of an older database keeps switched off and removed guests closed: read before anything can write the list.
	const goneFile = config.features.includes("app-login")
		? goneFileOf(deps.db)
		: null;
	if (goneFile)
		try {
			applyGone(deps.db, goneFile, deps.clock());
		} catch (error) {
			app.log.error(
				{ name: error instanceof Error ? error.name : "unknown" },
				"the list of switched off guests cannot be read: after a restore, switch them off again",
			);
		}
	// Before the first request, so a client on the LAN is not taken for the Internet for a moment at start.
	app.addHook("onReady", async () => accessService.refresh());
	let stopAccessTimer: (() => void) | undefined;
	app.addHook("onReady", async () => {
		stopAccessTimer = accessService.start();
	});
	app.addHook("onClose", async () => stopAccessTimer?.());
	app.addHook("onClose", async () => follow.stop());

	// Sampling runs while the app is ready and stops on close. The timer is 5 s with a subscriber, 30 s without.
	const metrics =
		deps.metrics ??
		new MetricsService({
			driver: deps.host.metrics,
			db: deps.db,
			onError: (error) =>
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"metrics sample failed",
				),
		});
	app.addHook("onReady", async () => metrics.start());
	app.addHook("onClose", async () => metrics.stop());

	// Created now, started with the app. It only talks to the host when the owner switched the terminal on.
	const terminalOn = config.features.includes("terminal");
	// The machines come later; sessions on a machine need to know its account by then.
	let terminalTargets: TerminalTargets | undefined;
	// The boxes come later too: a box is a terminal target by its id, with its own account.
	let boxTerminal: BoxTerminalTargets | undefined;
	// The saved ssh servers too.
	let serverTargets: ServerTerminalTargets | undefined;
	// ... and their files, with `terminal.servers` only.
	let serverFiles: ServerFiles | undefined;
	// ... and the boxes themselves: a job in a process of its own is given what it takes to reach the boxes its machines live on.
	let boxCredentials: ((ids: BoxId[]) => BoxCredentials) | undefined;
	const terminal =
		deps.terminal?.registry ??
		new TerminalRegistry({
			db: deps.db,
			driver: deps.host.terminal,
			user: config.loginUser ?? "neo",
			userFor: (target) =>
				terminalTargets?.userOf(target) ??
				boxTerminal?.userOf(target) ??
				serverTargets?.userOf(target),
			serverBlocked: (target) => serverTargets?.blocked(target) ?? false,
			noteSession: (target, error) => serverTargets?.noteSession(target, error),
			noteListed: (target, error) => serverTargets?.noteListed(target, error),
			hostName: () => new LookStore(deps.db).local().name,
			clock: deps.clock,
			scrollbackLines: () => readTerminalSettings(deps.db).scrollbackLines,
			log: (line) => app.log.info(line),
			onError: (error) =>
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"terminal reconcile failed",
				),
		});
	app.addHook("onReady", async () => {
		if (terminalOn) await terminal.start();
	});
	app.addHook("onClose", async () => terminal.stop());
	const pasteService = new PasteService({
		registry: terminal,
		driver: () => deps.host.terminal,
		vmsEnabled: () => config.features.includes("terminal.vms"),
		clock: deps.clock,
	});
	const machineFiles =
		deps.services?.machineFiles ??
		new MachineFiles({
			host: () => deps.files,
			registry: terminal,
			driver: () => deps.host.terminal,
			vmsEnabled: () => config.features.includes("terminal.vms"),
			servers: () => serverFiles,
			// made further down: asked only while a call is served
			machines: () => (machines?.loaded ? machines.list() : undefined),
			enrolmentOf: (id) => terminalTargets?.enrolmentOf({ id }),
			enrolledAs: (name) => terminalTargets?.enrolledUnder(name),
			boxName: (id) => terminalBoxName(id),
			build: deps.machineFilesBuild,
		});
	const archiveTickets =
		deps.services?.archiveTickets ??
		new Tickets<ArchiveTicketValue>({ clock: deps.clock });
	const refusals = createRefusalAudit(deps.db, deps.clock);
	const consoleRefusals = createRefusalAudit(deps.db, deps.clock, "console");
	const notesRefusals = createRefusalAudit(deps.db, deps.clock, "notes");
	// Jobs: created now, settled and polled once the app is ready, stopped on close.
	const jobsConfig: JobsConfig = deps.jobs ?? {
		root: join(tmpdir(), `neo-jobs-${process.pid}`),
		mode: "in-process",
	};
	const jobs =
		deps.services?.jobs ??
		new JobService({
			db: deps.db,
			root: jobsConfig.root,
			clock: deps.clock,
			mode: jobsConfig.mode,
			runner: jobsConfig.runner,
			host: deps.host,
			entry: jobsConfig.entry,
			pollMs: jobsConfig.pollMs,
			env: jobsConfig.env,
			boxes: {
				credentials: (ids) => {
					if (!boxCredentials)
						throw new NeoError("UNAVAILABLE", "Other boxes are not available");
					return boxCredentials(ids);
				},
			},
			onError: (error) =>
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"job poll failed",
				),
		});
	for (const impl of enabledJobKinds()) jobs.register(impl);
	app.addHook("onReady", async () => jobs.startup());
	app.addHook("onClose", async () => jobs.stop());
	// While a hardware check runs on this box (it leaves a tenth of the disk free and takes most of the free memory), heavy work does
	// not start next to it: a job is refused with a reason (below, once the check service exists), a machine, an update of neod and
	// a package upgrade are refused with the same reason, and what runs on a schedule (backups, auto-update, the disk scan) waits
	// at its gate and starts when the check is over, so nothing is skipped. The service is built later (`hwcheckService` is set
	// then), so a gate that is asked before that sees no check instead of an uninitialised constant.
	let hwcheckService: HwcheckService | undefined;
	const hwcheckHolds = (): boolean => holdsThisBox(hwcheckService);
	const hwcheckBlocks = (): string | null =>
		hwcheckHolds() ? HWCHECK_BUSY_TEXT : null;
	// What a restart of neod would cut off, and the hold on new work while a change that ends in one is under way. The
	// sources are added below, where the services exist.
	// A drive being set up, formatted or partitioned waits for an update of neod and for a hardware check, and they wait
	// for it, as does a restart of neod or of the server. The data disks are built later (`dataDisks` is set then).
	let dataDisks: DataDisks | undefined;
	let dockerStore: DockerStore | undefined;
	const diskWork = (): string | null =>
		dataDisks?.busy() ?? dockerStore?.work() ?? null;
	const restartGate = deps.services?.restart ?? new RestartGate();
	const restartHolds = (): string | null =>
		restartGate.holding() ? restartGate.reason() : null;
	holdJobs(restartGate, jobs);
	// Machines: the cache and the op queue exist only when the owner switched them on; they talk to libvirt once ready.
	const machinesOn = config.features.includes("machines");
	const reservePercent = () => readStorageSettings(deps.db).reservePercent;
	const uploadsDir =
		deps.uploads?.dir ?? join(tmpdir(), `neo-uploads-${process.pid}`);
	// what work in flight still writes on a disk: machines, apps' data and Docker's images know of each other
	const rooms = new DiskRooms();
	const guard =
		deps.services?.guard ??
		(machinesOn
			? createDiskGuard({
					driver: deps.host.vm,
					reservePercent,
					stagingDir: uploadsDir,
					rooms,
				})
			: permissiveGuard);
	const failed = (what: string) => (error: unknown) =>
		logBackgroundFailure(app.log, what, error);
	const machineLog =
		deps.services?.machineLog ??
		(machinesOn ? new MachineEventLog(deps.db, deps.clock) : undefined);
	const vmMetrics =
		deps.services?.vmMetrics ??
		(machinesOn
			? new VmMetricsService({
					driver: deps.host.vm,
					clock: deps.clock,
					db: deps.db,
					onError: failed("machine metrics sample failed"),
				})
			: undefined);
	app.addHook("onReady", async () => vmMetrics?.start());
	app.addHook("onClose", async () => vmMetrics?.stop());
	// Where the disks of machines can lie. The data disks are looked for when they are needed: they are put together later.
	const machinePlaces = machinesOn
		? new MachinePlaces({
				driver: deps.host.vm,
				helper: deps.host.helper,
				disks: () => dataDisks,
				work: () => diskWorkOf(jobs),
				startAgain: async (name): Promise<void> => {
					await machines?.power(name, "start", randomUUID(), { quiet: true });
				},
				say: (name, level, text): void => {
					machines?.record(name, level, "neo", text);
				},
				clock: deps.clock,
				onError: failed("the storage of machines on data disks failed"),
			})
		: undefined;
	app.addHook("onReady", async () => machinePlaces?.start());
	app.addHook("onClose", async () => machinePlaces?.stop());
	const machines =
		deps.services?.machines ??
		(machinesOn
			? new MachineService({
					places: machinePlaces,
					driver: deps.host.vm,
					db: deps.db,
					clock: deps.clock,
					guard,
					log: machineLog,
					runtime: new MachineRuntime(deps.db),
					vmMetrics,
					reservePercent,
					startBlocked: hwcheckBlocks,
					goingDown: (box) => services.ops?.power.goingDown(box) ?? null,
					helper: deps.host.helper,
					onError: failed("machine refresh failed"),
				})
			: undefined);
	app.addHook("onReady", async () => machines?.start());
	// Create jobs outlive a restart of neo: they claim their name and their clone source again (after jobs.startup).
	app.addHook("onReady", async () => {
		if (machines)
			await restoreCreateClaims(jobs, machines).catch(
				failed("create job claims could not be restored"),
			);
	});
	app.addHook("onClose", async () => machines?.stop());
	// The first starts neod set up: the CD with the hash of a password goes as soon as it can, a copy gets an identity of its own.
	const firstStarts = machines
		? new FirstStarts({
				db: deps.db,
				clock: deps.clock,
				machines,
				boxes: () => boxStore.list().map((box) => box.id),
				working: () =>
					["machine.create", "vm.restore", "machine.move"].some(
						(kind) => jobs.activeParams(kind as never).length > 0,
					),
				onError: (what, error) => failed(what)(error),
			})
		: undefined;
	if (machines && firstStarts) {
		machines.assertSettled = (name, what) =>
			firstStarts.assertSettled(name, what);
		jobs.onSettled((view, params) => {
			try {
				firstStarts.afterJob(view, params);
			} catch (error) {
				app.log.warn({ error }, "the first start of a machine was not noted");
			}
		});
		app.addHook("onReady", async () => firstStarts.start());
		app.addHook("onClose", async () => firstStarts.stop());
	}
	// ISO uploads: staged under the uploads directory; stale ones are swept every hour.
	const uploads =
		deps.services?.uploads ??
		(machines
			? new UploadStore({
					db: deps.db,
					dir: uploadsDir,
					clock: deps.clock,
					guard,
					driver: deps.host.vm,
				})
			: undefined);
	let sweeper: ReturnType<typeof setInterval> | undefined;
	app.addHook("onReady", async () => {
		if (!uploads) return;
		const sweep = () =>
			uploads
				.sweep(
					new Set(
						jobs
							.activeParams("iso.upload")
							.map((j) => (j.params as { uploadId?: string }).uploadId ?? ""),
					),
				)
				.catch((error) =>
					app.log.error(
						{ name: error instanceof Error ? error.name : "unknown" },
						"upload sweep failed",
					),
				);
		// The room open uploads promised before a restart is promised again before anything else asks for room.
		await uploads
			.restoreSpace()
			.catch(failed("upload disk room could not be restored"));
		void sweep();
		sweeper = setInterval(sweep, 3_600_000);
		sweeper.unref();
	});
	app.addHook("onClose", async () => {
		if (sweeper) clearInterval(sweeper);
	});
	// neo's self-update by tarball upload (wave 2, lane UN): follows a run that was going when neo restarted.
	const neoUpdate =
		deps.services?.neoUpdate ??
		(config.features.includes("updates")
			? createNeoUpdateService({
					db: deps.db,
					clock: deps.clock,
					helper: deps.host.helper,
					fallbackVersion: config.version,
					options: deps.neoUpdate,
					autoUpdateBusy: () =>
						jobs.list({ active: true, kind: "autoupdate.run" }).length > 0,
					startBlocked: hwcheckBlocks,
					restartBlocked: diskWork,
					leftBehind: (dbCopy) =>
						leftBehind(
							{
								db: deps.db,
								machinesOn: async (slot) =>
									(await machinePlaces?.keptOn(slot)) ?? [],
								dockerPlace: async () =>
									(await dockerStore?.place()) ?? "system",
								moving: () => [
									...(stackData?.moves.open().map((n) => n.stack) ?? []),
									...jobs
										.activeParams("stack.data-move")
										.map((j) => (j.params as { stack: string }).stack),
									...jobs
										.activeParams("machine.disk-move")
										.map((j) => (j.params as { name: string }).name),
								],
							},
							dbCopy,
						),
					hasDataDisks: () => new DataDiskStore(deps.db).list().length > 0,
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	app.addHook("onReady", async () => neoUpdate?.start());
	app.addHook("onClose", async () => neoUpdate?.stop());
	// NFS shares (4.2b): the helper writes the units, this service keeps them as the database says and watches them.
	const makeStorage = () =>
		new StorageService({
			db: deps.db,
			helper: deps.host.helper,
			clock: deps.clock,
			onError: (what, error) => failed(what)(error),
			log: app.log,
			...deps.storage,
		});
	// Docker's NAS folders and volumes (3.18) and its restic repository (4.4) live on these shares too.
	const storage =
		deps.services?.storage ??
		(config.features.includes("settings.storage") ||
		config.features.includes("machines.iso-nas") ||
		config.features.includes("docker") ||
		config.features.includes("notes")
			? makeStorage()
			: undefined);
	// An export that targets a folder on a share keeps the share mounted until it is done.
	if (storage) storage.registerUser(diskExportUser(jobs, storage));
	app.addHook("onReady", async () => storage?.start());
	app.addHook("onClose", async () => storage?.stop());
	const nas =
		deps.services?.nas ??
		(machines && storage
			? new NasService({
					db: deps.db,
					driver: deps.host.vm,
					clock: deps.clock,
					machines: () => machines.list(),
					storage,
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	// A machine that starts does not wait for a share that is known to be silent, and its discs are looked at as far as they can be.
	deps.host.vm.onDiscLook?.({
		shareSilent: () => nas?.unavailable() ?? false,
		log: (text) => app.log.warn(text),
	});
	// The ISO folder on a share keeps the share mounted while it is in use and keeps the NAS pools in step with it.
	app.addHook("onReady", async () => nas?.start());
	app.addHook("onClose", async () => nas?.stop());
	const exportsDirs = machines
		? (deps.exports ?? {
				dir: join(tmpdir(), `neo-exports-${process.pid}`),
				stagingDir: join(tmpdir(), `neo-staging-${process.pid}`),
			})
		: undefined;
	// VM backups and disk exports go into the restic repository of the Docker backups when this host has Docker backups (encrypted
	// on the share, with or without the state lock); the repository is built further down, so the port looks it up when it is used.
	const unavailableRepo = {
		ok: false as const,
		reason: "The Docker backups are not available on this host",
	};
	const vmRestic: VmResticPort | undefined =
		config.features.includes("docker") &&
		config.features.includes("docker.backups")
			? {
					repo: () =>
						dockerBackups?.vmRepository() ?? Promise.resolve(unavailableRepo),
					password: () => {
						if (!dockerBackups) throw new Error(unavailableRepo.reason);
						return dockerBackups.vmPassword();
					},
					forget: (ids, repo) => {
						if (!dockerBackups) throw new Error(unavailableRepo.reason);
						return dockerBackups.vmForget(ids, repo);
					},
					snapshots: (uuid, repo) => {
						if (!dockerBackups) throw new Error(unavailableRepo.reason);
						return dockerBackups.vmSnapshots(uuid, repo);
					},
					dump: (id, path, repo) => {
						if (!dockerBackups) throw new Error(unavailableRepo.reason);
						return dockerBackups.vmDump(id, path, repo);
					},
				}
			: undefined;
	// VM backups (4.3): a job per backup, the rows follow it; scratch volumes of a crashed run are swept after the jobs started.
	const backups =
		deps.services?.backups ??
		(machines && storage && config.features.includes("machines.backups")
			? new BackupService({
					db: deps.db,
					clock: deps.clock,
					storage,
					machines,
					jobs,
					dataKey: deps.dataKey,
					neoVersion: config.version,
					stagingDir: exportsDirs?.stagingDir,
					...(vmRestic ? { restic: vmRestic } : {}),
					// On an encrypted host a plain folder is never written (the repository is then required). Asked every time: a host that
					// gets its preboot.conf while neod runs is encrypted from then on.
					...(deps.services?.statelock
						? {
								stateLocked: () =>
									deps.services?.statelock?.configured === true,
							}
						: {}),
					...(deps.backupFreeBytes ? { freeBytes: deps.backupFreeBytes } : {}),
					// the box store is made further down: asked when a backup of a machine on another box has to name its box
					boxName: (id) => boxStore.get(id)?.name,
					helper: deps.host.helper,
					onError: (what, error) => failed(what)(error),
					onInfo: (message, detail) => app.log.info(detail, message),
					audit: (entry) =>
						writeAudit(deps.db, deps.clock(), { actor: "retention", ...entry }),
				})
			: undefined);
	app.addHook("onReady", async () => backups?.start());
	// before any onClose hook: those run last-registered first, and a layer must not start merging while they run
	app.addHook("preClose", async () => backups?.stopMerging());
	app.addHook("onClose", async () => backups?.stop());
	// One scheduler for every kind of backup (machines now, stacks in phase 3); a share is in use shortly before a backup is due.
	const backupScheduler =
		deps.services?.backupScheduler ??
		((backups ||
			(config.features.includes("docker") &&
				config.features.includes("docker.backups"))) &&
		storage
			? new BackupScheduler({
					// nothing starts while a hardware check runs here; what was due starts when it is over
					gate: scheduleGate(
						() => deps.catchUp?.ready("backups") ?? true,
						hwcheckHolds,
					),
					clock: deps.clock,
					jobs,
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	if (
		backups &&
		storage &&
		backupScheduler &&
		!deps.services?.backupScheduler
	) {
		backupScheduler.registerSubjectKind("machine", backups.machineKind());
		storage.registerUser(
			dueSoonUser({ clock: deps.clock, store: backups.store, zone: hostZone }),
		);
	}
	app.addHook("onReady", async () => backupScheduler?.start());
	app.addHook("onClose", async () => backupScheduler?.stop());
	// Machines as terminal targets: the driver resolves them through this, the registry lists their sessions.
	let terminalAccess = deps.services?.terminalAccess;
	let terminalBoxName: (id: string) => string | undefined = () => undefined;
	// Maintenance (made further down) collects the updates of a machine as soon as it is enrolled.
	let maintenanceRef: Maintenance | undefined;
	if (machines && terminalOn && config.features.includes("terminal.vms")) {
		terminalTargets = new TerminalTargets({
			db: deps.db,
			machines: () => machines.list(),
			// the boxes are made further down; asked only while a list is read
			boxName: (id) => terminalBoxName(id),
		});
		deps.host.terminal.useResolver?.(terminalTargets);
		const vault = deps.dataKey
			? { db: deps.db, dataKey: deps.dataKey, now: deps.clock }
			: undefined;
		terminalAccess ??= new TerminalAccessService({
			db: deps.db,
			targets: terminalTargets,
			machines: () => machines.list(),
			// the driver's own list: the machine service keeps one entry per name
			machinesAll: () => deps.host.vm.list(),
			detail: (name) => machines.get(name),
			address: async (name) => (await deps.host.vm.addresses(name))?.ip ?? null,
			vault,
			identity: vault ? createSshIdentity(vault) : undefined,
			registry: terminal,
			clock: deps.clock,
			onEnrolled: (m) =>
				void maintenanceRef?.vmCollector
					.collect(m.id)
					.catch((error) => failed("vm collection after enrolment")(error)),
			pretend:
				deps.host.terminal.runsHere === true &&
				deps.terminalAccess?.spawnPty === undefined,
			...deps.terminalAccess,
		});
	}
	const consoleTickets =
		deps.services?.consoleTickets ??
		(machinesOn ? new ConsoleTickets({ clock: deps.clock }) : undefined);
	// Docker stacks: the engine exists only when the owner switched `docker` on.
	let stackSleep: StackSleep | undefined;
	const dockerOn = config.features.includes("docker");
	const secrets = new SecretStore(deps.db, deps.dataKey, deps.clock);
	const stackRoots = deps.stacks ?? {
		projects: join(tmpdir(), `neo-stacks-${process.pid}`),
		state: join(tmpdir(), `neo-stacks-state-${process.pid}`),
	};
	// NAS shares for stacks (3.18): 2c's StorageService (the root helper owns the mount units and answers for their state).
	const nasStorage: NasStorage =
		deps.services?.nasStorage ?? storage ?? makeStorage();
	// A stack may bind a subfolder of the login user's home: looked at through the file helper only (neo cannot see /home)
	const homeBinds = deps.files
		? new HomeBinds({ targets: new HomeTargets({ files: deps.files }) })
		: undefined;
	// The boxes are made further down; the stack code asks about them when it needs one.
	let boxViews: (() => BoxView[]) | undefined;
	const stackBoxes: StackBoxes = {
		thisName: () => boxViews?.()[0]?.name ?? "this server",
		find: (id) => {
			const b = boxViews?.().find((v) => v.id === id && v.id !== "local");
			return b
				? {
						id: b.id,
						name: b.name,
						address: b.address,
						link: b.link,
						since: b.since,
						update: b.update,
					}
				: null;
		},
		// with the boxes feature off nothing is known of them, and no box counts as removed
		gone: (id) => boxViews?.().every((v) => v.id !== id) ?? false,
		docker: deps.host.dockers,
	};
	const stacks =
		deps.services?.stacks ??
		(dockerOn
			? new StackService({
					boxes: stackBoxes,
					...(homeBinds ? { homeBinds } : {}),
					// only shares Docker may use are listed to the compose analysis
					storage: {
						list: async () =>
							(await nasStorage.list())
								.filter((s) => s.purposes.includes("docker"))
								.map((s) => ({
									name: s.spec.name,
									path: nasStorage.pathOf(s.spec.name),
									mounted: s.status.state === "mounted",
									readOnly: s.spec.readOnly,
								})),
					},
					db: deps.db,
					docker: deps.host.docker,
					jobs,
					secrets,
					roots: { projects: stackRoots.projects, state: stackRoots.state },
					policy: policyFrom(stackRoots),
					clock: deps.clock,
					mode: process.env.NEO_HOST === "real" ? "real" : "mock",
					seedMock: process.env.NEO_HOST === "mock",
					tmpDir: stackRoots.tmpDir,
					directoryRoots: stackRoots.directoryRoots,
					onError: failed("stack refresh failed"),
				})
			: undefined);
	if (stacks && !deps.services?.stacks) {
		// A deleted stack gives its neo-proxy addresses and LAN subnets back (3.7).
		releaseAddressesOnDelete(
			stacks,
			new ProxyIpam(deps.db, stackRoots.proxySubnet ?? "172.30.0.0/16"),
			new LanSubnets(deps.db, stackRoots.lanSubnet ?? "172.29.0.0/16"),
		);
	}
	// Settling a deploy that ended while neod was down asks Docker (the stack's volumes and images).
	app.addHook("onReady", async () =>
		waitAMoment(async () => {
			await stacks?.start();
			await stacks?.settleAtStart();
		}, failed("the stacks could not be settled")),
	);
	app.addHook("onClose", async () => stacks?.stop());
	// The App Store (docs/app-store.md): catalog templates, converted and kept on this box.
	let catalog = deps.services?.catalog;
	if (stacks && !catalog && !deps.services?.stacks) {
		const at = {
			dir: deps.catalog?.dir ?? join(tmpdir(), `neo-catalog-${process.pid}`),
			// without a folder of its own (tests) neo never reaches out
			mock: deps.catalog?.mock ?? deps.catalog?.dir === undefined,
		};
		// The READMEs of the projects: fetched by the server only, kept next to the checkout. The mock host never reaches out and
		// keeps them in a folder of its own in the temporary one (the checkout's folder may not be there to write to).
		const readmeDir = at.mock
			? join(tmpdir(), `neo-catalog-readme-${randomUUID().slice(0, 8)}`)
			: `${at.dir}-readme`;
		if (at.mock)
			app.addHook("onClose", async () =>
				rm(readmeDir, { recursive: true, force: true }),
			);
		const readme = new ReadmeService({
			dir: readmeDir,
			clock: deps.clock,
			...(at.mock ? { get: { transport: mockReadmeTransport } } : {}),
		});
		const service = new CatalogService({
			readme,
			db: deps.db,
			clock: deps.clock,
			fetch: (signal) =>
				fetchCoolify({
					...at,
					exec: deps.catalog?.exec ?? spawnGit,
					signal,
				}),
			jobs,
			additional: Object.fromEntries(
				activeSources.flatMap((source) =>
					source === "coolify" ||
					(at.mock && source !== "casaos" && source !== "runtipi")
						? []
						: [
								[
									source,
									(signal: AbortSignal) =>
										fetchSource(source, {
											...at,
											exec: deps.catalog?.exec ?? spawnGit,
											signal,
										}),
								],
							],
				),
			) as CatalogDeps["additional"],
			pruneIcons: async (keys) => {
				if (!at.mock) await pruneIcons(at.dir, keys);
			},
			icon: checkoutIcons(at),
			validate: (input, o) => stacks.validate(input, o),
			onError: failed("catalog failed"),
		});
		stacks.onDeleted((row) => service.removeOrigin(row.id));
		if (deps.catalog?.dir) app.addHook("onReady", async () => service.start());
		app.addHook("onClose", async () => service.stop());
		catalog = service;
	}
	// Git sources (3.4): deploy keys, polling, signed webhooks on the tunnel ingress listener.
	const attentionSources: AttentionSource[] = [
		...(deps.services?.attentionSources ?? []),
	];
	if (neoUpdate) attentionSources.push(() => neoUpdate.attention());
	// What Compose may open (docs/stack-files.md): Home says when this server does not limit it, and which stacks it would
	// stop. Looked at in the background after each start. A host with no Docker of its own (the mock) has nothing to say.
	if (stacks && !deps.services?.stacks && deps.host.docker.wall) {
		const service = stacks;
		const wall = new WallNotice({
			docker: deps.host.docker,
			roots: { projects: stackRoots.projects, state: stackRoots.state },
			stacks: () => service.store.list().filter((row) => !isElsewhere(row)),
			work: join(tmpdir(), `neo-compose-wall-${process.pid}`),
			reportFile: process.env.NEO_WALL_REPORT ?? WALL_REPORT,
			onError: failed("the check of what Compose may open failed"),
		});
		attentionSources.push(() => wall.attention());
		app.addHook("onReady", async () => wall.start());
		app.addHook("onClose", async () => wall.stop());
	}
	let git = deps.services?.git;
	let cloudflareRef: CloudflareService | undefined = deps.services?.cloudflare;
	// rules made by hand in Cloudflare beside a public name of neod's, which neod refuses while sign-in to apps is on
	if (config.features.includes("app-login"))
		attentionSources.push(() => cloudflareRef?.outsideRules() ?? []);
	if (stacks && !git && !deps.services?.stacks) {
		const keys = new DeployKeys(
			deps.db,
			secrets,
			deps.clock,
			() => deps.git?.tmpDir ?? tmpdir(),
		);
		git = new GitStacks({
			db: deps.db,
			stacks,
			secrets,
			keys,
			// the mock host with a pretend repository (end-to-end specs, development) never starts git
			source: mockGitCompose(process.env)
				? mockGitSource()
				: new GitSource({
						db: deps.db,
						secrets,
						keys,
						clock: deps.clock,
						tmpDir: () => deps.git?.tmpDir ?? tmpdir(),
						...deps.git?.source,
					}),
			clock: deps.clock,
			// the public hostname of /hooks/*: the Cloudflare service's (3.11), once it exists
			hooksHostname:
				deps.git?.hooksHostname ??
				(() => cloudflareRef?.hooksHostname() ?? null),
			onError: failed("git source failed"),
		});
		git.attach();
		attentionSources.push(() => git?.attention() ?? []);
		const poller = new GitPoller({
			service: git,
			clock: deps.clock,
			intervalOverrideSeconds: deps.git?.pollSeconds,
			tickMs: deps.git?.pollSeconds ? 1000 : undefined,
			sweep: () => keys.sweepDrafts(),
			onError: failed("git poll failed"),
		});
		app.addHook("onReady", async () => poller.start());
		app.addHook("onClose", async () => poller.stop());
		if (deps.git?.ingress) {
			const ingress = await createIngressApp({
				largeHeaders: config.features.includes("app-login"),
				hooks: git,
				clock: deps.clock,
				audit: createRefusalAudit(deps.db, deps.clock, "webhook"),
				// the Access-gated panel (3.12): a request that passed the gate is handed to this very app
				panel: {
					state: () => cloudflareRef?.panelGate() ?? null,
					main: { routing: app.routing, server: app.server },
				},
			});
			const { port, host } = deps.git.ingress;
			app.addHook("onReady", async () => {
				await ingress.listen({ port, host: host ?? "127.0.0.1" });
			});
			app.addHook("onClose", async () => ingress.close());
		}
	}
	// Images, volumes, networks, containers and registries (3.9).
	let dockerServices = deps.services?.dockerServices;
	// Docker backups (4.4) need the volume list, and the volume list shows their state: bound after both exist.
	let dockerBackups: DockerBackupService | undefined =
		deps.services?.dockerBackups;
	let stackData = deps.services?.stackData;
	if (stacks && !dockerServices && !deps.services?.stacks) {
		dockerServices = new DockerServices({
			db: deps.db,
			docker: deps.host.docker,
			boxes: deps.host.dockers,
			jobs,
			secrets,
			clock: deps.clock,
			proxySubnet: stackRoots.proxySubnet ?? "172.30.0.0/16",
			redeploy: (stack) => stacks.requestAutoDeploy(stack, "image-update"),
			// the base images of the image projects are checked like the images stacks run
			extraRefs: () => imageProjects?.baseRefs() ?? [],
			net: { testRegistry: process.env.NEO_TEST_REGISTRY === "1" },
			// the iCloud worker an installed release runs by stays, labelled or not
			keepImages: (images) =>
				keptWorkerImages(NEO_UPDATE_PATHS.releases, images),
			// the mock host has its own registry: e2e and demos never ask Docker Hub
			...(process.env.NEO_HOST === "mock"
				? { remote: mockRegistryRemote(deps.host.docker) }
				: {}),
			nfsVolume: (name, nfs) => nfsVolumeSpec(name, nfs, nasStorage),
			// Files' list of volumes: the folder a NAS volume is, and why it is not opened while its share does not answer
			volumeShares: () => {
				const known = storage?.known() ?? [];
				const states = shareStates(known);
				return known.map(({ spec }, i) => ({
					name: spec.name,
					export: spec.export,
					reason: states[i]?.reason ?? null,
				}));
			},
			volumeImage: () =>
				process.env.NEO_RESTIC_IMAGE ||
				(process.env.NEO_HOST === "mock" ? MOCK_RESTIC_IMAGE : undefined),
			backupOf: (volume) => dockerBackups?.volumeInfo(volume) ?? null,
			dataOf: (name) => stackData?.volumeOf(name) ?? null,
			onError: failed("docker services failed"),
		});
		const docker = dockerServices;
		// Where apps' data lies, and moving it. A move that was cut off is settled by what the app's containers have mounted.
		stackData = createStackData({
			db: deps.db,
			clock: deps.clock,
			docker: deps.host.docker,
			helper: deps.host.helper,
			stacks,
			jobs,
			disks: () => dataDisks,
			sizes: () => docker.volumes.sizesNow(),
			statfs: promisedSpace(rooms),
			...(process.env.NEO_HOST === "mock"
				? { mockImage: "neo-mock-data-copy", watchMs: 0 }
				: {}),
			moved: (stackId, items) => dockerBackups?.dataMoved(stackId, items),
			say: (stack, message) =>
				writeAudit(deps.db, deps.clock(), {
					action: "stack.data.settled",
					target: stack,
					detail: { message },
				}),
			onError: (what, error) => failed(what)(error),
		});
		const { moves: dataMoves } = stackData;
		rooms.from(() =>
			promisedByDataMoves(dataMoves.notes.list(), (id) => jobs.get(id)),
		);
		app.addHook("onReady", async () => dataMoves.start());
		app.addHook("onClose", async () => dataMoves.stopLooking());
		app.addHook("onReady", async () => docker.start());
		app.addHook("onClose", async () => docker.stop());
	}
	// Image projects: folders with a Dockerfile that become local/<name> images (docs/stack-files.md).
	let imageProjects = deps.services?.imageProjects;
	// the snapshots of image projects' files: the image projects and the app service share one, so its locks cover both
	const imageFiles = imageProjectFiles(stackRoots.state, deps.clock);
	if (stacks && dockerServices && !imageProjects && !deps.services?.stacks) {
		imageProjects = new ImageProjectService({
			db: deps.db,
			docker: deps.host.docker,
			jobs,
			roots: { projects: stackRoots.projects, state: stackRoots.state },
			clock: deps.clock,
			updates: dockerServices.updates,
			stacks: stacks.store,
			files: imageFiles,
			onError: failed("image projects failed"),
		});
		const projects = imageProjects;
		// a deploy that succeeded settles the stored "newer local build" answer of the local images the stack runs (N-3)
		stacks.onDeployed((_row, revision) => projects.stackDeployed(revision));
		// after `jobs.startup()`: a build whose job ended with the last process is settled, the queue goes on
		app.addHook("onReady", async () => {
			projects.start();
			await projects.settle();
		});
		app.addHook("onClose", async () => projects.stop());
	}
	// NAS storage of stacks (3.18): the mounts of a stack, the storage gate of deploys and starts, and the watch that
	// starts waiting stacks when their share is back.
	let stackMounts = deps.services?.stackMounts;
	// A message when storage a stack needs is not ready (the same gate deploys and starts use); the backups ask it too.
	let stackStorageGate: ((row: StackRow) => Promise<string | null>) | undefined;
	let stackDiskUse: DiskUser | undefined;
	let storageWatch: NasWatch | undefined;
	if (stacks && dockerServices && !stackMounts && !deps.services?.stacks) {
		const docker = dockerServices;
		const mounts = new StackMounts({
			...(homeBinds ? { homeBinds } : {}),
			db: deps.db,
			store: stacks.store,
			docker: deps.host.docker,
			storage: nasStorage,
			volumes: () => docker.volumes.list(),
			composeView: composeViewOf(stacks),
			composeText: (row) => stacks.composeText(row),
			projectsRoot: stacks.roots.projects,
			dataPaths: (row, text) =>
				stackData ? dataPathsFor(stackData.store, row.id, text) : [],
			overrideText: (row) => {
				const file = stacks.layoutOf(row).override;
				try {
					return existsSync(file) ? readFileSync(file, "utf8") : null;
				} catch {
					return null;
				}
			},
			modelText: (row) => {
				const file = stacks.layoutOf(row).frozen;
				try {
					return existsSync(file) ? readFileSync(file, "utf8") : null;
				} catch {
					return null;
				}
			},
		});
		stackMounts = mounts;
		const data = stackData;
		const gates = new StorageGates();
		gates.register("nas", createNasGate(nasStorage));
		// the data disks are built further down: the gate asks for them when it is asked
		gates.register(
			"block",
			createBlockGate(() => dataDisks, deps.clock),
		);
		stackStorageGate = async (row) => {
			const wanted = await mounts.depsOf(row, gates);
			return (
				(await gates.firstNotReady(wanted))?.message ??
				// a disk is ready there, and it is not the one with the app's data
				data?.otherDisk(row) ??
				null
			);
		};
		// 2c's Disk > NAS shares refuses unmount and remove while a running stack uses the share
		nasStorage.registerUser((share) => mounts.usersOf(share));
		const wanted = new NasWanted(deps.db, deps.clock);
		// a data disk is not taken out of use under a stack that runs on it, or waits for it
		stackDiskUse = {
			kind: "app",
			usedBy: async (slot) => [
				...new Set([
					...(await mounts.usersOfDisk(slot, (id) => wanted.has(id))),
					...(data?.usedBy(slot) ?? []),
				]),
			],
			// also those that are off and have a folder of the owner's own there
			keptOn: async (slot) => [
				...new Set([
					...(await mounts.usersOfDisk(slot, () => true)),
					...((await data?.keptOn(slot)) ?? []),
				]),
			],
			// a move that was cut names the disk it goes to in its note
			names: (diskId) =>
				(data?.moves.notes.list() ?? []).flatMap((n) =>
					n.toDisk === diskId && n.to !== "system" ? [n.to] : [],
				),
		};
		const watch = new NasWatch({
			gates,
			wanted,
			clock: deps.clock,
			// `NEO_NAS_WATCH_MS` shortens the poll in tests; the default is 30 s
			intervalMs: Number(process.env.NEO_NAS_WATCH_MS) || undefined,
			log: (line) => app.log.warn(line),
			host: {
				stacks: () =>
					stacks.store
						.list()
						.filter((s) => s.deployedRev !== null && !stackSleep?.dormant(s.id))
						.map((s) => ({ id: s.id, name: s.name })),
				depsOf: async (id) => {
					const row = stacks.store.byId(id);
					return row ? mounts.depsOf(row, gates) : [];
				},
				containers: async (name) => {
					const mine = (
						await deps.host.docker.containers({ all: true })
					).filter((c) => c.project === name && !finishedOneShot(c));
					return countContainers(mine);
				},
				busy: (name) =>
					stacks.busyByName().has(name) ||
					!!stackSleep?.dormant(stacks.store.byName(name)?.id ?? ""),
				up: (name) =>
					stacks.action(
						{ name: name as StackName, action: "up", opId: randomUUID() },
						"automation",
					),
				stop: (name) => stacks.stopForStorage(name),
				sameDisk: (id, slot) =>
					data?.store
						.rows(id)
						.some((r) => r.place === slot && data.moves.knows(r)) ?? false,
			},
			onError: failed("nas watch failed"),
		});
		stacks.attachNas({
			gates,
			depsOf: (row) => mounts.depsOf(row, gates),
			nextDepsOf: (row, next) => mounts.nextDepsOf(row, gates, next),
			refused: (row, bad) => watch.refused(row.id, bad),
			wanted: (row) => wanted.mark(row.id),
			stopped: (row) => wanted.stopped(row.id, stacks.store.maxRev(row.id)),
			waiting: (row) => watch.waitingFor(row.id),
		});
		// a deploy that succeeded is the owner asking for the stack to run
		stacks.onDeployed(async (row, revision) => {
			if ((await mounts.depsOf(row, gates)).length > 0)
				wanted.deployed(row.id, revision.rev);
		});
		stacks.onDeleted((row) => {
			wanted.clear(row.id);
			mounts.forget(row.id);
		});
		storageWatch = watch;
		attentionSources.push(() => watch.attention());
		app.addHook("onReady", async () => watch.start());
		app.addHook("onClose", async () => watch.stop());
	}
	// Volume and stack-folder backups to a NAS share with restic (4.4); the schedule is 2c's scheduler.
	if (
		stacks &&
		dockerServices &&
		storage &&
		!dockerBackups &&
		!deps.services?.stacks &&
		config.features.includes("docker.backups")
	) {
		const docker = dockerServices;
		// The mock host has no restic: a fake one keeps its repository in memory, so the panel and e2e can try the backups.
		const mockRestic =
			process.env.NEO_HOST === "mock" ? new FakeRestic(deps.clock) : undefined;
		if (mockRestic) {
			// the copies of apps' data are the mock Docker's own
			const own = deps.host.docker.runOnce.bind(deps.host.docker);
			deps.host.docker.runOnce = (spec) =>
				spec.labels?.[DATA_LABEL] === "1"
					? own(spec)
					: mockRestic.runOnce(spec);
			deps.host.docker.runOnceStream = mockRestic.runOnceStream;
			mockRestic.synthVolumes = true;
			// e2e only (B7): `NEO_MOCK_RESTIC_FAIL=backup` makes every backup of the mock fail, so a spec can see the notification
			const failing = process.env.NEO_MOCK_RESTIC_FAIL;
			if (failing && /^[a-z-]{2,20}$/.test(failing))
				mockRestic.fail[failing] = "the mock restic is set to fail";
		}
		// likewise the databases behind the dumps (B5): the mock containers answer the dump and load scripts with a few rows
		if (process.env.NEO_HOST === "mock")
			deps.host.docker.execStream = new FakeDatabases(
				deps.host.docker,
			).execStream;
		const created = new DockerBackupService({
			db: deps.db,
			secrets,
			clock: deps.clock,
			zone: hostZone,
			jobs,
			storage,
			// the backups are of this server's volumes and folders: a stack on a box is not one of them (yet)
			stacks: {
				list: () => stacks.store.list().filter((row) => !row.box),
				byName: (name) => {
					const row = stacks.store.byName(name);
					return row?.box ? null : row;
				},
				byId: (id) => {
					const row = stacks.store.byId(id);
					return row?.box ? null : row;
				},
				layoutOf: (row) => stacks.layoutOf(row),
				services: async (name, o) =>
					(await stacks.knownServices(name, o)).map((s) => ({
						name: s.name,
						image: s.image,
						mounts: s.mounts,
					})),
				busy: (name) => stacks.busyByName().has(name),
			},
			volumes: () => docker.volumes.list(),
			...(stackData ? { data: stackData } : {}),
			docker: deps.host.docker,
			dumps: {
				containers: (filter) => deps.host.docker.containers(filter),
				transport: localDumpTransport(deps.host.docker),
			},
			image: () =>
				process.env.NEO_RESTIC_IMAGE ||
				(mockRestic ? MOCK_RESTIC_IMAGE : undefined),
			gate: stackStorageGate,
			cacheDir: process.env.NEO_RESTIC_CACHE ?? "/var/lib/neo/restic-cache",
			projectsRoot: stackRoots.projects,
			...bindRootsOf(),
			scratchDir: stackRoots.tmpDir ?? tmpdir(),
			onError: (what, error) => failed(what)(error),
		});
		dockerBackups = created;
		if (backupScheduler && !deps.services?.backupScheduler)
			backupScheduler.registerSubjectKind("stack", created.subjectKind());
		storage.registerUser(created.inUse);
		attentionSources.push(() => created.attention());
		app.addHook("onReady", async () => created.settle());
		// restic containers a killed neo left behind hold the repository lock (review 7, N2-m3)
		const sweepRestic = async () => {
			const swept = await sweepResticContainers(deps.host.docker, {
				jobRunning: jobRunningOf(jobs),
				log: (message) => app.log.warn(message),
			});
			if (swept.length > 0)
				app.log.info(
					{ containers: swept },
					"restic containers of an earlier start were removed",
				);
		};
		const sweepAgain = retrying(
			sweepRestic,
			undefined,
			undefined,
			failed("restic container sweep failed again"),
		);
		app.addHook("onClose", async () => sweepAgain.stop());
		app.addHook("onReady", async () => {
			const sweepFailed = failed("restic container sweep failed");
			// a sweep that fails never keeps neod from starting, now or before; it is made again later
			const first = () =>
				sweepRestic().catch((error) => {
					sweepFailed(error);
					sweepAgain.schedule(error);
				});
			await waitAMoment(first, sweepFailed);
		});
	}
	// Notifications (B7): e-mail and Web Push to neo's own app. The mock host of the e2e specs may name a fake push service (loopback
	// http) that the allowlist lets through; a real host ignores the variable.
	const mockPushOrigin =
		process.env.NEO_HOST === "mock" &&
		/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(
			process.env.NEO_MOCK_PUSH_ORIGIN ?? "",
		)
			? process.env.NEO_MOCK_PUSH_ORIGIN
			: undefined;
	const notify =
		deps.services?.notify ??
		createNotify({
			db: deps.db,
			secrets,
			clock: deps.clock,
			origins: config.origins,
			mockPushOrigin,
			onError: (what, error) => failed(what)(error),
		});
	// A browser that waits for the owner's approval is told to their approved devices. Not awaited: the sign-in that asked
	// answers the same, and as fast, whether or not a device can be reached.
	const offBrowserPush = deps.auth.devices.onWaiting((request) => {
		notify
			.browserWaiting(
				request,
				() => deps.auth.devices.claimPush(request.id),
				hostZone(),
			)
			.catch(failed("the push message about a waiting browser failed"));
	});
	app.addHook("onClose", async () => offBrowserPush());
	// The items layer of the Backups app (B1): every backed-up thing in one list, one state rule, one attention source. It reads the
	// VM engine and the Docker service, and the kinds that have a table of their own (neo, host folders) live in `backup_item`.
	const backupItems =
		deps.services?.backupItems ??
		(backups || dockerBackups
			? wireBackupItems({
					db: deps.db,
					clock: deps.clock,
					zone: hostZone,
					jobs,
					backups,
					dockerBackups,
					stacks: stacks?.store,
					scheduler: deps.services?.backupScheduler
						? undefined
						: backupScheduler,
					restoredRoot: process.env.NEO_RESTORED_DIR ?? "/var/lib/neo/restored",
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	if (backupItems && !deps.services?.backupItems) {
		// neo's own daily backup (B2): the hooks go onto the items layer's `neo` kind; a restore in place is reported after the restart
		const neoSelf = attachNeoSelfBackup({
			items: backupItems,
			db: deps.db,
			jobs,
			restic: dockerBackups,
			clock: deps.clock,
			zone: hostZone,
			// Memory's conversations, also while the feature is off (`memory` is made further down, before any backup runs)
			conversations: deps.memory?.dir
				? conversationsForBackup(
						{
							db: deps.db,
							clock: deps.clock,
							dir: deps.memory.dir,
							nas: nasStorage,
							bind: deps.memory.nasBind
								? createMemoryNasBind(deps.host.helper)
								: undefined,
							hostname,
						},
						() => memory,
					)
				: undefined,
			onError: (what, error) => failed(what)(error),
		});
		if (neoSelf) {
			app.addHook("onReady", async () => neoSelf.onReady());
			app.addHook("onClose", async () => neoSelf.detach());
		}
		// Browse, downloads, "what changed" and the restore of single files (B4)
		const browsing = attachBrowse({
			items: backupItems,
			restic: dockerBackups,
			docker: deps.host.docker,
			jobs,
			db: deps.db,
			clock: deps.clock,
			zone: hostZone,
			stacks: stacks?.store,
			projectDirOf: (row) =>
				(stacks as NonNullable<typeof stacks>).layoutOf(row).projectDir,
			restoredRoot: process.env.NEO_RESTORED_DIR ?? "/var/lib/neo/restored",
			// every folder of a backup is answered from a per-snapshot index (next to restic's cache); see browse/snapshot-index.ts
			index: {},
			onError: (what, error) => failed(what)(error),
		});
		if (browsing) app.addHook("onClose", async () => browsing.detach());
		attentionSources.push(() => backupItems.attention());
		// Failed, overdue and never-backed-up items, an unreachable repository and a failed check become messages (B7)
		const itemsNotify = attachItemsNotify({
			items: backupItems,
			notify,
			onError: (what, error) => failed(what)(error),
		});
		app.addHook("onClose", async () => itemsNotify.detach());
		app.addHook("onReady", async () => backupItems.start());
		app.addHook("onClose", async () => backupItems.stop());
	}
	// The iCloud archive: a backup item whose runs are jobs; the copy runs in a confined container of the worker's image.
	let icloud = deps.services?.icloud;
	if (
		!icloud &&
		backupItems &&
		!deps.services?.backupItems &&
		dockerOn &&
		secrets.available &&
		(process.env.NEO_HOST === "real" || process.env.NEO_HOST === "mock")
	) {
		const wired = wireICloud({
			db: deps.db,
			secrets,
			clock: deps.clock,
			zone: hostZone,
			jobs,
			items: backupItems,
			docker: deps.host.docker,
			storage,
			repositoryDir: async () =>
				(await dockerBackups?.settings())?.repository.path ?? null,
			announce: createAnnouncer(notify),
			// a folder in the login user's home folder: looked at and made through the file service only
			...(deps.files
				? {
						home: {
							targets: new HomeTargets({ files: deps.files }),
							files: deps.files,
						},
					}
				: {}),
			layout: () => readLayout(deps.db, hostname),
			// Immich's stack changes with the folder of the Photos when they move
			...(stacks ? { stacks: stackOpsOf(stacks) } : {}),
			...(process.env.NEO_HOST === "mock"
				? {
						moveRoot: join(
							process.env.NEO_ICLOUD_ROOT
								? dirname(process.env.NEO_ICLOUD_ROOT)
								: tmpdir(),
							"storage-move",
						),
						mock: {
							localRoot: process.env.NEO_ICLOUD_ROOT,
							takeoutLocalRoot: process.env.NEO_TAKEOUT_ROOT,
							homeRoot: process.env.NEO_MOCK_FILES_DIR,
						},
					}
				: {}),
		});
		icloud = wired;
		// Not waited for: a container stuck on a NAS that is off stops only when the NAS answers, and the start would fail.
		app.addHook("onReady", async () => {
			void wired.sweep().catch(failed("icloud container sweep failed"));
		});
	}
	// The Google Photos import: jobs that run a confined worker over a Takeout folder; no backup item, no secret.
	let takeout = deps.services?.takeout;
	if (
		!takeout &&
		dockerOn &&
		(process.env.NEO_HOST === "real" || process.env.NEO_HOST === "mock")
	) {
		const wired = wireTakeout({
			db: deps.db,
			secrets,
			clock: deps.clock,
			jobs,
			docker: deps.host.docker,
			storage,
			repositoryDir: async () =>
				(await dockerBackups?.settings())?.repository.path ?? null,
			// a folder in the login user's home folder: looked at and made through the file service only
			...(deps.files
				? {
						home: {
							targets: new HomeTargets({ files: deps.files }),
							files: deps.files,
						},
					}
				: {}),
			zone: hostZone,
			layout: () => readLayout(deps.db, hostname),
			...(process.env.NEO_HOST === "mock"
				? {
						moveRoot: join(
							process.env.NEO_TAKEOUT_ROOT
								? dirname(process.env.NEO_TAKEOUT_ROOT)
								: tmpdir(),
							"storage-move",
						),
						mock: {
							localRoot: process.env.NEO_TAKEOUT_ROOT,
							stateDir: process.env.NEO_TAKEOUT_STATE,
							homeRoot: process.env.NEO_MOCK_FILES_DIR,
						},
					}
				: {}),
		});
		takeout = wired.service;
		attentionSources.push(() =>
			takeoutAttention(wired.store, { icloudLastRunAt: wired.icloudLastRunAt }),
		);
		// Not waited for, like the iCloud sweep.
		app.addHook("onReady", async () => {
			void wired.service
				.sweep()
				.catch(failed("takeout container sweep failed"));
		});
	}
	// Other servers over SSH (B6): the two kinds of items of a server and the service the Add a server sheet talks to. The mock host's
	// fake server answers the dump scripts with the same fake databases the local stacks use.
	const mockRemote =
		process.env.NEO_HOST === "mock"
			? (deps.host.remote as MockRemote | undefined)
			: undefined;
	if (mockRemote)
		mockRemote.execStream = new FakeDatabases({
			containers: async () =>
				mockRemote.containers().map(
					(c) =>
						({
							id: c.id,
							image: c.image,
							state: c.running ? "running" : "exited",
							service: c.service,
							project: c.project,
						}) as unknown as ContainerRecord,
				),
		}).execStream as unknown as MockRemote["execStream"];
	const backupServers =
		deps.services?.backupServers ??
		(backupItems && !deps.services?.backupItems
			? wireBackupServers(backupItems, {
					db: deps.db,
					secrets,
					clock: deps.clock,
					zone: hostZone,
					jobs,
					remote: deps.host.remote,
					dockerBackups,
					restoredRoot: process.env.NEO_RESTORED_DIR ?? "/var/lib/neo/restored",
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	// The daily scan of the saved servers for what is not backed up (12:00 host time) and the message it leaves on Home.
	if (backupServers) {
		attentionSources.push(() => backupServers.attention());
		if (!deps.services?.backupServers) {
			app.addHook("onReady", async () => backupServers.scans?.start());
			app.addHook("onClose", async () => backupServers.scans?.stop());
		}
	}
	// The gateway: Caddy's configuration from the database. It talks to Caddy once the app is ready.
	// The lock page's certificate: with the state lock configured, Caddy also gets the panel name's own certificate and a helper
	// operation copies it to /etc/neo/unlock-tls (after each configuration Caddy took, and daily).
	let gatewayRef: { names?: () => GatewayNames | null } | undefined;
	const unlockTls = deps.services?.statelock?.wantsUnlockCertificate
		? new UnlockTlsSync({
				sync: (name) => deps.host.helper.call("statelock.tls.sync", { name }),
				panelName: () => {
					const names = gatewayRef?.names?.();
					return names ? panelHost(names) : null;
				},
				log: { warn: (o, m) => app.log.warn(o, m) },
			})
		: undefined;
	const gateway =
		deps.services?.gateway ??
		(config.features.includes("gateway")
			? new Gateway({
					db: deps.db,
					clock: deps.clock,
					caddy: deps.host.caddy,
					units: deps.host.units,
					addresses: deps.host.addresses,
					panelPort: config.port ?? 8080,
					issuer: "acme",
					acmeCa: "production",
					log: {
						warn: (o, m) => app.log.warn(o, m),
						error: (o, m) => app.log.error(o, m),
					},
					// Desktop-only routes ask neo's service-auth socket; a published panel name of the same site may frame them
					// (the gateway keeps only the https origins of the zone's site).
					svcAuthSocket: deps.desktop?.svcAuth?.socket,
					audienceOf: config.features.includes("app-login")
						? (route) => storedClient(deps.db, route.owner)?.id ?? null
						: undefined,
					publicIdOf: config.features.includes("app-login")
						? (host, routes) => publicRouteIdAt(deps.db, routes, host)
						: undefined,
					// the sign-in host, only while the feature is on
					appLoginSocket: config.features.includes("app-login")
						? deps.appLogin?.socket
						: undefined,
					sleep: () => stackSleep?.gatewayInput(),
					extraPanelOrigins: () => cloudflareRef?.panelOrigins() ?? [],
					...(unlockTls
						? { unlockCertificate: true, onLoaded: () => unlockTls.kick() }
						: {}),
					...deps.gateway,
				})
			: undefined);
	gatewayRef = gateway;
	// Sleep when idle: the routes of a sleeping stack wait at neo's waker, every other request goes past neo.
	if (stacks && gateway && !deps.services?.gateway) {
		// The mock host's sockets live in a folder of their own, which a test may name to reach them.
		const real = process.env.NEO_HOST === "real";
		const named = real ? undefined : process.env.NEO_SLEEP_DIR;
		const own =
			real || named ? undefined : mkdtempSync(join(tmpdir(), "neo-s-"));
		const dir = named ?? own;
		if (named) mkdirSync(named, { recursive: true });
		const sleep = new StackSleep({
			db: deps.db,
			stacks,
			gateway,
			docker: deps.host.docker,
			activity: deps.host.activity,
			caddy: deps.host.caddy,
			paths: dir
				? {
						waker: join(dir, "wake.sock"),
						logPort: 0,
						markers: join(dir, "markers"),
						heartbeat: join(dir, "beat.sock"),
						remove: join(dir, "remove.sock"),
					}
				: SLEEP_PATHS,
			// the mock host has no app that could answer: started is ready, unless a test holds it back with a file
			...(dir
				? { probe: async () => !existsSync(join(dir, "not-ready")) }
				: {}),
			jobs,
			now: deps.clock,
			ipam: new ProxyIpam(deps.db, stackRoots.proxySubnet ?? "172.30.0.0/16"),
			error: failed("stack sleep"),
			events: () => activityService?.events,
			attached: () =>
				new Set(
					terminal
						.list()
						.filter(
							(s) =>
								s.state === "running" && (s.controller || s.mirrors.length),
						)
						.map((s) => s.target),
				),
		});
		stackSleep = sleep;
		app.addHook("onReady", async () =>
			sleep.start().catch(failed("stack sleep socket")),
		);
		app.addHook("onClose", async () => {
			await sleep.close();
			if (own) rmSync(own, { recursive: true, force: true });
		});
	}
	// The LAN's network is the gateway's source too: when the gateway sees it change, so does the policy's classification.
	gateway?.onChange(() => void accessService.refresh());
	if (unlockTls) {
		app.addHook("onReady", async () => unlockTls.start());
		app.addHook("onClose", async () => unlockTls.stop());
	}
	// The web address of a machine (2b.5): a machine is reached on a private LAN address only (additive with phase 3's rules).
	let webAddress = deps.services?.webAddress;
	if (gateway && machines && config.features.includes("machines.web-address")) {
		gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
		webAddress ??= new WebAddressService({
			db: deps.db,
			gateway,
			machines: () => machines.list(),
			clock: deps.clock,
			nics: async (name) => (await machines.get(name)).nics,
			addresses: deps.host.addresses,
			log: { warn: (o, m) => app.log.warn(o, m) },
		});
	}
	// Custom LAN apps (9.11): the target check is the gateway's upstream policy for owner kind `app`.
	let appTargets = deps.services?.appTargets;
	// The owner's own apps of the Desktop view (9.5). Links work with `desktop` alone; routing needs the gateway (below).
	let desktopApps = deps.services?.desktopApps;
	if (gateway && !appTargets) {
		appTargets = new AppTargets({
			// With the desktop off nobody can see or remove a custom app: its routes are left out of Caddy's configuration.
			enabled: () => config.features.includes("desktop"),
			ownAddresses: deps.gateway?.ownAddresses ?? (() => []),
			interfaces: () =>
				Object.entries(networkInterfaces()).flatMap(([name, list]) =>
					(list ?? [])
						.filter((i) => i.family === "IPv4")
						.map((i) => ({ name, address: i.address, cidr: i.cidr ?? "" })),
				),
			docker: dockerOn ? deps.host.docker : undefined,
			proxySubnet: stackRoots.proxySubnet,
			lanSubnet: stackRoots.lanSubnet,
			dockerPool: stackRoots.dockerPool,
			resolve4: deps.desktop?.resolve4,
			log: { warn: (o, m) => app.log.warn(o, m) },
		});
		const off = appTargets.register(gateway);
		app.addHook("onClose", async () => off());
		attentionSources.push(() =>
			disabledAppAttention(gateway, (id) => desktopApps?.titleOf(id)),
		);
	}
	// Also without the feature when there is a gateway: the sweep of orphaned app routes below does not depend on it (the
	// router still needs the feature for every procedure).
	if (!desktopApps && (config.features.includes("desktop") || gateway))
		desktopApps = new DesktopApps({
			db: deps.db,
			clock: deps.clock,
			gateway,
			targets: appTargets,
			stacks: stacks
				? {
						list: () => stacks.store.list(),
						services: async (name) => (await stacks.get(name))?.services ?? [],
					}
				: undefined,
			lanIp: () => stackRoots.lanIp ?? null,
			log: { warn: (o, m) => app.log.warn(o, m) },
		});
	if (gateway && desktopApps) {
		const sweeper = desktopApps;
		const offSweep = gateway.registerRecheck(() => sweeper.sweepOrphans());
		app.addHook("onClose", async () => offSweep());
	}
	app.addHook("onReady", async () => {
		// Docker's networks are read before the first apply, so an app route that collides with one is never served. A Docker that
		// does not answer is not waited for: the check then knows this server's interfaces (Docker's bridges are among them), and
		// the gateway's later re-checks read the networks again.
		let answered = false;
		const reading = (async () => {
			await appTargets?.refresh();
			answered = true;
		})();
		await waitAMoment(() => reading, failed("app target check failed"));
		const late = !answered;
		// An app route without an app (a crash between the two writes) is removed before the first configuration.
		await desktopApps?.sweepOrphans().catch(() => undefined);
		await gateway?.start();
		// Networks read too late for the first configuration: the app routes are judged again with what was found.
		if (late)
			void reading
				.then(
					() => gateway?.recheckApps(),
					// told above, by the wait
					() => undefined,
				)
				.catch(failed("app target check failed"));
	});
	app.addHook("onClose", async () => gateway?.stop());
	// The private DNS of the gateway: dnsmasq on the Tailscale address (and later the LAN address).
	const dns =
		deps.services?.dns ??
		(gateway
			? new Dns({
					db: deps.db,
					clock: deps.clock,
					gateway,
					units: deps.host.units,
					addresses: deps.host.addresses,
					log: { warn: (o, m) => app.log.warn(o, m) },
					// with the state lock: the locked-mode instances read their configuration from the readable root (review I5)
					...(deps.services?.statelock?.configured
						? { lockedDir: UNLOCK_DNS_DIR }
						: {}),
					...deps.dns,
				})
			: undefined);
	app.addHook("onReady", async () => dns?.start());
	app.addHook("onClose", async () => dns?.stop());
	// Internal names, direct ports and the tunnel server of stacks (3.8): routes in the gateway for the stacks' addresses.
	let publishing = deps.services?.publishing;
	if (stacks && !publishing && !deps.services?.stacks) {
		const tunnelPort = Number(
			process.env.NEO_CADDY_TUNNEL_PORT ?? TUNNEL_DEFAULT_PORT,
		);
		const created = new Publishing({
			db: deps.db,
			stacks,
			gateway,
			ipam: new ProxyIpam(deps.db, stackRoots.proxySubnet ?? "172.30.0.0/16"),
			docker: deps.host.docker,
			clock: deps.clock,
			proxySubnet: stackRoots.proxySubnet ?? "172.30.0.0/16",
			lanSubnet: stackRoots.lanSubnet ?? "172.29.0.0/16",
			lanIp: () => stackRoots.lanIp ?? null,
			tunnel: deps.git?.ingress
				? {
						port: tunnelPort,
						ingressPort: deps.git.ingress.port,
						dropSocket: deps.drop?.publicSocket ?? DROP_PUBLIC_SOCKET,
						...(config.features.includes("app-login") &&
						config.features.includes("app-login.provider")
							? {
									signinSocket:
										deps.signIn?.publicSocket ?? SIGNIN_PUBLIC_SOCKET,
								}
							: {}),
					}
				: undefined,
			// the web address of a machine is published only where the machines feature is wired in
			machines:
				machines && webAddress
					? { byId: (id) => machines.list().find((m) => m.id === id) }
					: undefined,
			onError: failed("publishing failed"),
		});
		attentionSources.push(() => created.attention());
		// The gateway starts in its own onReady hook above; the routes are put when it answers.
		app.addHook("onReady", async () => created.start());
		app.addHook("onClose", async () => created.stop());
		publishing = created;
		// a machine's public name is served only while it runs at the pinned address: follow its state and address
		if (machines && webAddress) {
			const onMachines = (event: MachinesEvent) => {
				void created.machinesChanged(event);
			};
			machines.events.on("change", onMachines);
			app.addHook("onClose", async () =>
				machines.events.off("change", onMachines),
			);
		}
	}
	// App builder: an app is an image project and two stacks; this is the plumbing the Assistant's app tools call.
	let apps = deps.services?.apps;
	let appsSettings = deps.services?.appsSettings;
	let appsOffload = deps.services?.appsOffload;
	if (stacks && publishing && imageProjects && !apps) {
		const projects = imageProjects;
		const stackService = stacks;
		appsSettings = createAppsSettings({
			db: deps.db,
			clock: deps.clock,
			stacksRoot: stackRoots.projects,
			mountRoot: MOUNT_ROOT,
			shares: async () => (await nasStorage.list()).map((m) => m.spec.name),
			isStackFolder: (name) => stackService.store.byName(name) !== null,
			probe: probeAppFolder,
		});
		const settingsService = appsSettings;
		apps = createAppService({
			images: imageProjects,
			files: imageFiles,
			stacks,
			publishing,
			jobs,
			docker: deps.host.docker,
			dockers: deps.host.dockers,
			ipam: new ProxyIpam(deps.db, stackRoots.proxySubnet ?? "172.30.0.0/16"),
			assertLocalFolder: (dir) => assertLocalFolder(dir, MOUNT_ROOT),
			clock: deps.clock,
			appsRoot: () => settingsService.appsRoot(),
			owner: {
				uid: process.getuid?.() ?? 1000,
				gid: process.getgid?.() ?? 1000,
			},
			addressOf: (label) => {
				const names = gateway?.names();
				return names ? internalUrl(label, names) : null;
			},
			audit: (entry) => writeAudit(deps.db, deps.clock(), entry),
		});
		const appService = apps;
		// the app's own network goes with its dev stack, however the stack is deleted (the owner in the Docker app, an offload, a rollback)
		stackService.onDeleted(async (row) => {
			const app = /^(.+)-dev$/.exec(row.name)?.[1];
			if (app && appService.isApp(app))
				await appService.removePreviewNetwork(app).catch((error) => {
					failed("app network removal failed")(error);
				});
		});
		appsOffload = createAppOffload({
			apps: appService,
			images: projects,
			stacks: stackService,
			jobs,
			activity: appService.activity,
			settings: () => settingsService.get().offload,
			// the share is mounted first (a share that does not answer is UNAVAILABLE); the archive job writes it from the host's namespace
			shareDir: async (share) => {
				await nasStorage.ensureMounted(share as MountName);
				return nasStorage.pathOf(share as MountName);
			},
			clock: deps.clock,
			audit: (entry) => writeAudit(deps.db, deps.clock(), entry),
			onError: failed("app offload failed"),
		});
		const offload = appsOffload;
		appService.attachLoadBack((name) => offload.loadBack(name));
		// the idle stop of dev stacks every 5 minutes, the offload sweep once a day; neither runs on a host that is shutting down
		let stopSweeps: (() => void)[] = [];
		app.addHook("onReady", async () => {
			// an app a stopped neo left `offloading` is `local` again: its files were still all there
			offload.recover();
			stopSweeps = [
				startIdleSweep({
					activity: appService.activity,
					stacks: stackService,
					docker: deps.host.docker,
					jobs,
					isLocal: (name) => projects.store.byName(name)?.appState === "local",
					onError: failed("app idle stop failed"),
				}),
				startOffloadSweep(offload, failed("app offload failed")),
			];
		});
		app.addHook("onClose", async () => {
			for (const stop of stopSweeps) stop();
			stopSweeps = [];
		});
	}
	// Cloudflare (3.11): the management token, the remote-managed tunnel, DNS and Access for public names.
	let cloudflare = deps.services?.cloudflare;
	if (stacks && publishing && !cloudflare && !deps.services?.stacks) {
		const published = publishing;
		const tunnelPort = Number(
			process.env.NEO_CADDY_TUNNEL_PORT ?? TUNNEL_DEFAULT_PORT,
		);
		const created = new CloudflareService({
			db: deps.db,
			secrets,
			clock: deps.clock,
			gateway,
			refreshTunnel: () => published.refreshTunnel(),
			reapply: async () => gateway?.apply(),
			api: deps.gateway?.cloudflare?.api ?? CLOUDFLARE_API,
			certsUrl: deps.cloudflare?.accessCerts,
			caddyPort: deps.cloudflare?.caddyPort ?? tunnelPort,
			stacks: stacks.store,
			services: async (name) =>
				(await stacks.knownServices(name)).map((s) => s.name),
			// the public names of machines own their target; its checks are the web address's (`assertMachineUpstream`)
			machines:
				machines && webAddress
					? {
							byName: (name) => machines.list().find((m) => m.name === name),
							byId: (id) => machines.list().find((m) => m.id === id),
							loaded: () => machines.loaded,
							assertUpstream: (id, port, scheme, acknowledged) => {
								const machine = machines.list().find((m) => m.id === id);
								if (!machine)
									throw new NeoError(
										"NOT_FOUND",
										"That machine does not exist",
									);
								return webAddress.assertMachineUpstream(
									machine,
									port,
									scheme,
									acknowledged,
								);
							},
						}
					: undefined,
			fetch: deps.cloudflare?.fetch,
			sleep: deps.cloudflare?.sleep,
			reconcileMs: deps.cloudflare?.reconcileMs,
			audit: (action, target) =>
				writeAudit(deps.db, deps.clock(), { action, target }),
			onError: failed("cloudflare failed"),
			// the cloudflared unit (3.12): its token file, restart and log
			process: new Cloudflared({
				units: deps.host.units,
				tokenFile:
					deps.cloudflare?.tunnel?.tokenFile ??
					join(tmpdir(), `neo-cloudflared-${process.pid}`, "tunnel.token"),
				logFile:
					deps.cloudflare?.tunnel?.logFile ??
					join(tmpdir(), `neo-cloudflared-${process.pid}`, "cloudflared.log"),
				metrics: deps.cloudflare?.tunnel?.metrics ?? "http://127.0.0.1:20241",
				fetch: deps.cloudflare?.fetch,
			}),
		});
		// a deleted stack's names go in Cloudflare too; webhook mode makes the hooks hostname
		published.hostnameCleanup = (id) => created.removeForStack(id);
		// and so do the public names of a machine when the machine is deleted (not when one web address is removed)
		if (webAddress)
			webAddress.publicNamesCleanup = (id) =>
				created.removeMachineHostnames(id);
		stacks.onSettings(async (_id, patch) => {
			if (patch.autoDeploy?.mode === "webhook") await created.ensureHooks();
		});
		attentionSources.push(() => created.attention());
		app.addHook("onReady", async () => created.start());
		app.addHook("onClose", async () => created.stop());
		cloudflare = created;
		cloudflareRef = created;
	}
	if (cloudflare) {
		// the published panel's https origin and Host name, only while publishing is on (S8, R5)
		const known = cloudflare;
		const unregister = registerOriginSource(() => known.panelOrigins());
		app.addHook("onClose", async () => unregister());
	}
	{
		// the addresses `neo gateway also-at` added: read on every request, so the command acts at the next one
		const unregister = registerOriginSource(() => readAlsoAt(deps.db));
		app.addHook("onClose", async () => unregister());
	}
	// Origins, Host names, transport mode and client address: re-evaluated on every request (S7, S8).
	const policy = createPanelPolicy({
		origins: config.origins,
		port: config.port ?? 8080,
		gateway: () => gateway,
	});
	// The chat view of terminal sessions that run Claude Code: followers of the transcripts, shared by viewers, polled over the
	// terminal's own ssh only while a view is open.
	// The mod sender: the inbox of messages for the Claude sessions, the send policy, and the bridge server whose
	// per-machine sockets the machines' links forward (only while a chat view of the machine is open).
	const claudeBridge =
		deps.services?.claudeBridge ??
		(terminalOn && deps.host.terminal.runScript
			? createClaudeBridge({
					db: deps.db,
					now: deps.clock,
					run: (options) => {
						const terminal = deps.host.terminal;
						if (!terminal.runScript)
							throw new Error("This host cannot run scripts on a machine");
						return terminal.runScript(options);
					},
				})
			: undefined);
	if (claudeBridge) {
		const sweep = setInterval(() => claudeBridge.inbox.sweep(), 5_000);
		sweep.unref();
		app.addHook("onClose", async () => {
			clearInterval(sweep);
			await claudeBridge.server.stop();
		});
	}
	// Answering Claude Code's dialogs from the chat view: the arm records, the per-machine approval socket and the inbox. Its link and
	// hook events come from the event hub below (read lazily: the hub needs the socket of this service first).
	let claudeEventsRef: EventHub | undefined;
	// Claude Code on saved ssh servers (made further down, with the servers): its hub and roster answer for `srv-*`.
	let claudeServers: ClaudeServers | undefined;
	// a saved server that was silent has let neod in (its chat, VS Code): its sessions are asked for again now
	const serverAnswered = (target: string) => {
		terminal.askAgain(target);
		void terminal.look(target).catch(() => {});
	};
	const hubOf = (target: string) =>
		isServerTarget(target) ? claudeServers?.hub : claudeEventsRef;
	let approvalKey: Buffer | undefined;
	const claudeApprovals =
		deps.services?.claudeApprovals ??
		(terminalOn && deps.host.terminal.runScript && claudeBridge
			? new ApprovalService({
					run: (options) => {
						// a saved server is asked only while it is switched on and listened to
						if (options.target && isServerTarget(options.target)) {
							if (!claudeServers)
								throw new Error("This host has no saved servers");
							return claudeServers.run(options);
						}
						const driver = deps.host.terminal;
						if (!driver.runScript)
							throw new Error("This host cannot run scripts on a machine");
						return driver.runScript(options);
					},
					driverTarget: (target) => (target === "host" ? undefined : target),
					link: {
						acquire: (target) => hubOf(target)?.acquire(target) ?? (() => {}),
						transport: (target) => hubOf(target)?.transport(target) ?? "off",
						pluginTrusted: (target) =>
							hubOf(target)?.pluginTrusted(target) ?? null,
					},
					hookEvents: (target, cb) =>
						hubOf(target)?.subscribe(target, cb) ?? (() => {}),
					sessionName: (id) => terminal.title(id)?.full,
					terminalEnded: (id) => {
						const session = terminal.get(id);
						return !session || session.state === "ended";
					},
					notify,
					audit: (row) =>
						writeAudit(deps.db, deps.clock(), {
							actor: row.actor ?? "system",
							action: row.action,
							target: row.target,
							...(row.ip !== undefined ? { ip: row.ip } : {}),
							detail: row.detail,
						}),
					// the HMAC key of the audit rows lives in the vault: 32 random bytes made on first use, none without the vault
					auditKey: () => {
						approvalKey ??= readAuditKey(secrets);
						return approvalKey;
					},
					clock: deps.clock,
				})
			: undefined);
	if (claudeApprovals)
		app.addHook("onClose", async () => {
			await claudeApprovals.stop();
		});
	// The hook events of the neo plugin: one link per watched machine, held by the followers of that machine.
	const claudeEvents =
		deps.services?.claudeEvents ??
		(terminalOn
			? new EventHub({
					driver: () => deps.host.terminal,
					...(claudeBridge
						? {
								forwards: async (target: string) => [
									{
										name: "bridge" as const,
										localSocket: await claudeBridge.server.listen(target),
									},
									...(claudeApprovals
										? [
												{
													name: "approve" as const,
													localSocket: await claudeApprovals.listen(target),
												},
											]
										: []),
								],
							}
						: {}),
				})
			: undefined);
	claudeEventsRef = claudeEvents;
	// The chat view works on saved servers too: their scripts, reads and events come from `ClaudeServers`.
	const chatDriver = () =>
		routeClaudeDriver(deps.host.terminal, () => claudeServers);
	const chatEvents = claudeEvents
		? routeClaudeEvents(claudeEvents, () => claudeServers?.hub)
		: undefined;
	// A message that waits for the mod (held while Claude works) keeps its machine's link open for up to 30 minutes, whether a chat view is open or not.
	if (claudeBridge && chatEvents) {
		const letGo = holdLinksWhileOpen(claudeBridge.inbox, chatEvents);
		app.addHook("onClose", async () => letGo());
	}
	app.addHook("onClose", async () => claudeEvents?.stop());
	const claudeView =
		deps.services?.claudeView ??
		(terminalOn
			? new ClaudeViewService({
					driver: chatDriver,
					...(chatEvents ? { events: chatEvents } : {}),
					...(claudeBridge ? { bridge: claudeBridge.inbox } : {}),
				})
			: undefined);
	app.addHook("onClose", async () => claudeView?.stop());
	// Without the mod, a message is typed into the pane (the tmux route): one worker per pane, started by the sender and by the view.
	const claudeTmux =
		deps.services?.claudeTmux ??
		(claudeBridge && claudeView && chatEvents && deps.host.terminal.runScript
			? new TmuxSender({
					inbox: claudeBridge.inbox,
					service: claudeView,
					driver: chatDriver,
					hub: chatEvents,
					now: deps.clock,
				})
			: undefined);
	if (claudeBridge && claudeView && claudeTmux) {
		claudeView.enableTmuxRoute();
		claudeBridge.sender.setTmux(claudeTmux);
		app.addHook("onClose", async () => claudeTmux.stop());
	}
	// Push for Claude Code: a waiting prompt, a long turn that finished or a turn that failed. One look per machine with running
	// sessions and the plugin's events; nothing is looked at while push is not set up (no device, or every Claude switch off).
	if (
		terminalOn &&
		claudeView &&
		deps.host.terminal.runScript &&
		deps.host.terminal.readClaudeTranscript
	) {
		const driver = deps.host.terminal;
		const claudeKinds = [
			"claude.waiting",
			"claude.finished",
			"claude.failed",
		] as const;
		// the notifier asks the loop for a fresh look before it says that a prompt waits (the loop is made right after it)
		let confirmWaiting: ((o: Observation) => Promise<boolean>) | undefined;
		const notifyLoop = new NotifyLoop({
			notifier: new ClaudeNotifier({
				notify,
				watched: (target, id) => claudeView.watched(target, id),
				approvalPending: (target, session) =>
					claudeApprovals?.hasPending(target, session) ?? false,
				confirmWaiting: (o) => confirmWaiting?.(o) ?? Promise.resolve(true),
				serverName: (target) => claudeServers?.nameOf(target),
			}),
			// a saved server has a roster and a hub of its own (`ClaudeServers`)
			roster: {
				get: (target, options) =>
					(
						(isServerTarget(target) && claudeServers?.roster) ||
						claudeView.roster
					).get(target, options),
			},
			...(claudeEvents
				? {
						events: {
							acquire: (target, options) =>
								hubOf(target)?.acquire(target, options) ?? (() => {}),
							subscribe: (target, listener) =>
								hubOf(target)?.subscribe(target, listener) ?? (() => {}),
							hookState: (target, session) =>
								hubOf(target)?.hookState(target, session),
							transport: (target) => hubOf(target)?.transport(target) ?? "off",
							pluginTrusted: (target) =>
								hubOf(target)?.pluginTrusted(target) ?? null,
							seen: (target) => hubOf(target)?.seen(target) ?? new Set(),
						},
					}
				: {}),
			server: (target) => claudeServers?.status(target),
			// the push says the machine itself, so the title without it
			sessions: () => {
				const titles = terminal.titles();
				return terminal
					.list()
					.map((s) => ({ ...s, name: titles.get(s.id)?.name ?? s.name }));
			},
			// a machine with terminal access set up; container shells and unknown targets have no chat view
			isMachine: async (target) =>
				config.features.includes("terminal.vms") &&
				terminalTargets?.userOf(target) !== undefined,
			enabled: () =>
				notify.deviceCount() > 0 &&
				(claudeKinds.some((k) => notify.eventOn(k)) ||
					// a dialog on a saved server is also the "needs you" push
					(notify.eventOn("claude.approval") &&
						claudeServers?.anyOn() === true)),
			read: (options) => {
				if (!driver.readClaudeTranscript)
					throw new Error("This host cannot read transcripts");
				return driver.readClaudeTranscript(options);
			},
		});
		confirmWaiting = (o) => notifyLoop.confirmWaiting(o);
		notifyLoop.start();
		app.addHook("onClose", async () => notifyLoop.stop());
	}
	// "Open in VS Code": code-server on the machine of a terminal session, published as a desktop-only gateway route.
	let vscode = deps.services?.vscode;
	// saved servers as places for it (made further down, with the servers): the owner's switch per server
	let vscodeServers: VsCodeServers | undefined;
	if (!vscode && terminalOn && config.features.includes("vscode")) {
		const loginUser = config.loginUser ?? "neo";
		const hostMachine: VsCodeMachine = {
			ownerId: "host",
			target: "host",
			// the window's title: what the owner named this server, also after a rename
			get label() {
				return new LookStore(deps.db).local().name ?? "This host";
			},
			user: loginUser,
			vm: false,
			unusable: null,
			ssh: { host: null, port: 22 },
		};
		const machineOf = (machine: Machine): VsCodeMachine | undefined => {
			const row = terminalTargets?.enrolmentOf(machine);
			if (!row) return undefined;
			return {
				ownerId: machine.id,
				target: machine.name,
				label: machine.name,
				user: row.user,
				vm: true,
				unusable:
					machine.state !== "running"
						? `${machine.name} is not running`
						: !machine.ip
							? `${machine.name} has no address yet; try again in a moment`
							: null,
				ssh: { host: machine.ip ?? null, port: row.port },
			};
		};
		const created = new VsCodeService({
			driver: () => deps.host.terminal,
			answered: serverAnswered,
			gateway: () => gateway,
			locate: (target) => {
				if (target === "host") return hostMachine;
				if (isServerTarget(target)) {
					const server = vscodeServers?.machine(target);
					if (!server)
						throw new NeoError("NOT_FOUND", "There is no such server");
					return server;
				}
				const machine = machines?.list().find((m) => m.name === target);
				const found = machine && machineOf(machine);
				if (!found)
					throw new NeoError(
						"NOT_FOUND",
						`${target} has no terminal access set up (Machines > ${target} > Terminal access)`,
					);
				return found;
			},
			locateOwner: (ownerId) => {
				if (ownerId === "host") return hostMachine;
				if (isServerTarget(ownerId)) return vscodeServers?.machine(ownerId);
				const machine = machines?.list().find((m) => m.id === ownerId);
				return machine && machineOf(machine);
			},
			// The same reserved directory the gateway's policy accepts for the route.
			socketDir: deps.gateway?.vscodeSocketDir,
			// A VM enrolled by an older release has a key line that forbids the forward: neo makes it current before the first tunnel of every start (a current line answers `unchanged`).
			updateAccess: deps.dataKey
				? async (machine, signal) => {
						const key = listKeys({
							db: deps.db,
							dataKey: deps.dataKey as Buffer,
							now: deps.clock,
						}).find((k) => k.isDefault);
						if (!key)
							throw new NeoError("CONFLICT", "neod has no default ssh key");
						return updateTerminalAccess(
							deps.host.terminal,
							machine.target,
							key.publicKey,
							signal,
						);
					}
				: undefined,
			clock: deps.clock,
			idleMinutes: () => readVsCodeSettings(deps.db).idleMinutes,
			audit: (entry) => writeAudit(deps.db, deps.clock(), entry),
			onError: (error) =>
				logBackgroundFailure(app.log, "vscode background work failed", error),
		});
		vscode = created;
		app.addHook("onReady", async () => {
			created.begin();
			void created
				.recover()
				.catch((error) =>
					logBackgroundFailure(app.log, "vscode recover failed", error),
				);
		});
		app.addHook("onClose", async () => created.end());
	}
	// A route of the VS Code app outlives its switch: nothing manages it when `vscode` is off, and a machine's route when
	// `terminal.vms` is off. Take them out of the gateway at start (grants already given end by themselves).
	if (gateway) {
		const vmsOn = config.features.includes("terminal.vms");
		const serversOn = config.features.includes("terminal.servers");
		app.addHook("onReady", async () => {
			// Decision: each vscode route on its own (the kind has no slots, so route.owner removes exactly that route).
			for (const route of gateway.routes()) {
				if (route.owner.kind !== "vscode") continue;
				const { id } = route.owner;
				if (
					vscode &&
					(id === "host" || (isServerTarget(id) ? serversOn : vmsOn))
				)
					continue;
				await gateway
					.removeRoute(route.owner)
					.catch((error) =>
						logBackgroundFailure(
							app.log,
							"removing the route of VS Code failed",
							error,
						),
					);
			}
		});
	}
	// The protected apps: the grants, and the service-auth listener Caddy asks, for the Desktop view's desktop-only apps and
	// for signing in to apps (`app-login`), which needs neither of the desktop features.
	let serviceGrants = deps.services?.serviceGrants;
	let assistantAccess = deps.services?.assistantAccess;
	let desktop = deps.services?.desktop;
	// the panel changes the pass key through the same object the sign-in signs with
	let passKeys = deps.services?.passKeys;
	const desktopOn =
		config.features.includes("desktop") &&
		config.features.includes("desktop.services");
	const appLoginOn = config.features.includes("app-login");
	if (gateway && !desktop && (desktopOn || appLoginOn)) {
		// the sign-ins of guests, with the feature only: without it no grant of a guest is live
		const guestSessions = appLoginOn
			? createGuestSessions(deps.db, deps.clock)
			: undefined;
		serviceGrants ??= new ServiceGrants({
			clock: deps.clock,
			routes: () => gateway.routes(),
			names: () => gateway.names(),
			isLive: (id) => deps.auth.isActive(id),
			isGuestLive: (id) => guestSessions?.live(id) ?? false,
			isAssistantLive: (id) =>
				appLoginOn &&
				assistantLive(deps.db, deps.clock(), id, (session) =>
					deps.auth.isActive(session),
				),
			db: deps.db,
			loginEnabled: () => config.features.includes("app-login"),
		});
		const kept = serviceGrants;
		const sweeper = setInterval(() => {
			try {
				kept.sweep();
				guestSessions?.sweep();
			} catch (error) {
				app.log.warn(
					{ name: error instanceof Error ? error.name : "unknown" },
					"sweeping app grants failed",
				);
			}
		}, 10 * 60_000);
		sweeper.unref();
		app.addHook("onClose", async () => clearInterval(sweeper));
		const networkOfHeaders = (
			headers: IncomingHttpHeaders,
			ip: string | undefined,
		) => forceNetwork?.(headers) ?? accessService.classify(ip, "main");
		passKeys = appLoginOn
			? createPassKeys(deps.db, secrets, deps.clock)
			: undefined;
		// a key that left the list while neod was down, or long after the last pass
		passKeys?.sweep();
		const appLogin = passKeys
			? createAppLogin({
					db: deps.db,
					clock: deps.clock,
					routes: () => gateway.routes(),
					names: () => gateway.names(),
					grants: kept,
					isLive: (id) => deps.auth.isActive(id),
					session: (cookie, network) => deps.auth.validate(cookie, network),
					network: networkOfHeaders,
					passKeys,
					version: config.version,
					pictureOf: (route) => desktop?.icons.held(route) ?? null,
					accessFor: async (id) => (await cloudflareRef?.accessFor(id)) ?? null,
					upstreamOf: (row) => publishing?.publicUpstream(row) ?? null,
				})
			: undefined;
		if (appLogin) {
			assistantAccess = createAssistantAccess({
				db: deps.db,
				clock: deps.clock,
				routes: () => gateway.routes(),
				names: () => gateway.names(),
				gateway,
				grants: kept,
				isLive: (id) => deps.auth.isActive(id),
				network: (address) => networkOfHeaders({}, address),
				stack: judgeStack({
					containersOf: async (stackId) => {
						const name = stacks?.store.byId(stackId)?.name;
						return name && stacks
							? ((await stacks.get(name))?.containerList ?? null)
							: null;
					},
					docker: deps.host.docker,
				}),
			});
			const leaves = assistantAccess;
			attentionSources.push(() =>
				assistantAttention(
					leaves.running(),
					readDesktopPrefs(deps.db).regional,
				),
			);
			attentionSources.push(() =>
				appLoginAttention(
					deps.db,
					gateway.routes(),
					passKeys?.usable(),
					gateway.applyFailed(),
					cloudflareRef?.unreadableNames(),
				),
			);
			attentionSources.push(() => loginMethodAttention(deps.db, deps.clock()));
			appLogin.panel(app, (request) => networkOfRequest(request));
			const signInSocket = config.features.includes("app-login.provider")
				? deps.signIn?.apiSocket
				: undefined;
			if (signInSocket) {
				const records = createRecords(deps.db, deps.clock);
				const clients = createOidcClients(
					deps.db,
					secrets,
					deps.clock,
					records,
				);
				const keys = createProviderKeys(deps.db, secrets, deps.clock);
				// a key that left the list while neod was down
				keys.sweep();
				const signInRefusals = createRefusalCount(deps.clock);
				const signInLog = createSignInLog(deps.db, deps.clock);
				attentionSources.push(() =>
					signInAttention(deps.db, {
						clients,
						keysUsable: () => keys.usable(),
						manyRefused: signInRefusals.many,
					}),
				);
				const hostname =
					deps.signIn?.hostname ??
					(() => cloudflareRef?.signInHostname() ?? null);
				const door = createSignInDoor({
					db: deps.db,
					clock: deps.clock,
					hostname,
					rpId: () => rpIdOf(deps.db),
					keys,
					clients,
					records,
					log: signInLog,
					passkeys: createPublicPasskeys(deps.db, {
						log: signInLog,
						now: deps.clock,
						rpId: () => rpIdOf(deps.db),
						origin: () => {
							const host = hostname();
							return host ? `https://${host}` : null;
						},
						clients,
						refused: signInRefusals.note,
					}),
					onError: (name) =>
						app.log.warn({ name }, "a call of the public sign-in failed"),
				});
				const sweeper = setInterval(() => {
					try {
						records.sweep();
					} catch (error) {
						app.log.warn(
							{ name: error instanceof Error ? error.name : "unknown" },
							"sweeping sign-in records failed",
						);
					}
				}, 60_000);
				sweeper.unref();
				app.addHook("onReady", async () => {
					// the group of the folder (setgid) is who may open it
					try {
						await listenOnSocket(door, signInSocket, 0o660);
					} catch (error) {
						// without its folder the public sign-in is not reached; everything else of neod runs
						app.log.error(
							{ code: (error as NodeJS.ErrnoException).code },
							"the socket for the public sign-in could not be opened",
						);
					}
				});
				app.addHook("onClose", async () => {
					clearInterval(sweeper);
					await door.close();
				});
			}
			if (deps.appLogin) {
				const signIn = await appLogin.signIn();
				const { socket } = deps.appLogin;
				app.addHook("onReady", async () => {
					await listenOnSocket(signIn, socket);
				});
				app.addHook("onClose", async () => signIn.close());
			}
		}
		// Desktop apps: what was handed out is judged as a session is, and what is open through it goes with it.
		const handedOut = serviceGrants;
		handedOut.guard(
			(from, route) =>
				from.network !== null &&
				(from.ip === undefined ||
					accessService.classify(from.ip, "main") === from.network) &&
				mayOpenRoute(levelsOn(deps.db, from.network), route),
		);
		handedOut.onDropped((routes) => {
			for (const route of routes)
				if (route.owner.kind === "vscode") vscode?.cut(route.owner.id);
		});
		let judgedPolicy = readPolicy(deps.db);
		const judgeGrants = () => {
			const now = readPolicy(deps.db);
			const concerned = vscodeToCut(judgedPolicy, now);
			judgedPolicy = now;
			handedOut.judge();
			if (concerned) vscode?.cutWhere(concerned);
		};
		follow.watch(judgeGrants);
		// the policy may have changed while neod was not running
		app.addHook("onReady", async () => judgeGrants());
		// a session also ends by time, with no change of the policy
		const judgeAgain = setInterval(() => {
			try {
				judgeGrants();
			} catch (error) {
				logBackgroundFailure(app.log, "judging app grants failed", error);
			}
		}, 30_000);
		judgeAgain.unref();
		app.addHook("onClose", async () => clearInterval(judgeAgain));
		if (desktopOn)
			desktop = new DesktopServices({
				gateway,
				grants: serviceGrants,
				clock: deps.clock,
				stackName: (id) => stacks?.store.byId(id)?.name,
				machineName: (uuid) =>
					machines?.list().find((m) => m.id === uuid)?.name,
				appName: (id) => desktopApps?.titleOf(id),
				vscodeName: (id) => vscode?.nameOf(id),
				setStackAuth: publishing
					? (id, slot, auth, options) =>
							publishing.setAuth(id, slot, auth, options)
					: undefined,
				probeGet: deps.desktop?.probeGet,
				iconsDir: deps.desktop?.iconsDir,
				iconGet: deps.desktop?.iconGet,
				// The owner's compose file, read as data: a `neo.icon` label on the service that this internal name (slot) of the
				// stack points at.
				stackIconLabel: stacks
					? async (stackId, slot) => {
							const row = stacks.store.byId(stackId);
							const name = exposuresOf(deps.db, stackId).find(
								(e) => e.id === slot,
							);
							if (!row || !name) return undefined;
							// (a file neod does not read gives no icon)
							const text = await stacks.composeText(row).catch(() => null);
							return text === null
								? undefined
								: iconLabelOf(text, name.service);
						}
					: undefined,
				// Whether the stack behind a route runs: one bounded, shared read of Docker's containers, then a lookup per route.
				ownerRun: stacks
					? stackOwnerRun({
							runningServices: () => stacks.runningServices(),
							stackName: (id) => stacks.store.byId(id)?.name,
							serviceOf: (id, slot) =>
								exposuresOf(deps.db, id).find((e) => e.id === slot)?.service,
							// opening the app of a sleeping stack wakes it: no "not running, Start" next to the moon
							asleep: (id) => !!stackSleep?.dormant(id),
						})
					: undefined,
				onError: (error) =>
					app.log.warn(
						{ err: error instanceof Error ? error.message : String(error) },
						"desktop icons",
					),
			});
		if (deps.desktop?.svcAuth) {
			const listener = await createServiceAuthApp({
				grants: kept,
				login: appLogin?.gate,
				publicGate: appLogin?.publicGate,
				network: networkOfHeaders,
				panelOrigins: () => gateway.framePanelOrigins(),
				audit: createRefusalAudit(deps.db, deps.clock, "desktop-ticket"),
			});
			const { socket } = deps.desktop.svcAuth;
			// Until it listens, Caddy's auth subrequest fails (502) and the app is closed.
			app.addHook("onReady", async () => {
				await listenOnSocket(listener, socket);
			});
			app.addHook("onClose", async () => listener.close());
		}
	}
	const wallpaper =
		deps.services?.wallpaper ??
		(config.features.includes("desktop")
			? new WallpaperStore(
					deps.desktop?.wallpaperDir ??
						join(tmpdir(), `neo-wallpaper-${process.pid}`),
				)
			: undefined);
	// The Notes app: the store is plain SQLite, so it exists whatever the feature says; only `services.notes`, the router
	// and the sync socket honour the flag.
	const notesOn = config.features.includes("notes");
	const notesBase: NotesService = deps.services?.notes ?? {
		store: createNotesStore(deps.db, { clock: deps.clock }),
		events: createNotesEvents(),
	};
	const noteTree = createNoteTreeReader(notesBase.store);
	// The root helper bind-mounts the chosen share's Notes folder onto one path under neo's state; this keeps it in line with
	// the setting and is asked again when a root check finds it missing.
	const notesBind =
		notesBase.bind ??
		(notesOn
			? createNotesBindControl({
					db: deps.db,
					helper: deps.host.helper,
					clock: deps.clock,
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	// The files, the JSON backup and the storage status over one root. Without a share the copy goes to `notes.dir`
	// (main: /var/lib/neo/notes); with neither, nothing is written and the status says "unconfigured".
	const notesFiles =
		notesBase.files ??
		(notesOn
			? createNotesFilesService({
					db: deps.db,
					nas: nasStorage,
					bind: procNotesBind(() => notesBind?.request()),
					localDir: deps.notes?.dir ?? null,
					clock: deps.clock,
					tree: noteTree,
					content: createNoteContentSource(notesBase.store),
					backup: {
						onError: (what, error) => failed(what)(error),
						// a copy is deleted from the share only for an id the database recorded as deleted for good
						deleted: { has: (id) => notesBase.store.wasDeleted(id) },
					},
				})
			: undefined);
	const noteVersions =
		notesBase.versions ??
		createNoteVersions({ db: deps.db, clock: deps.clock });
	const reminders =
		notesBase.reminders ??
		createReminders({
			db: deps.db,
			clock: deps.clock,
			notify,
			events: notesBase.events,
			...(deps.db.$client.memory
				? {}
				: { markFile: join(dirname(deps.db.$client.name), "reminders.mark") }),
			onError: (what, error) => failed(what)(error),
		});
	const notes: NotesService = {
		...notesBase,
		files: notesFiles,
		nas: notesBase.nas ?? nasStorage,
		bind: notesBind,
		versions: noteVersions,
		reminders,
		databases:
			notesBase.databases ??
			createNoteDatabases({
				db: deps.db,
				clock: deps.clock,
				store: notesBase.store,
				events: notesBase.events,
				versions: noteVersions,
				files: notesFiles?.attachments,
				reminders,
				onError: (what, error) => failed(what)(error),
			}),
		mentions:
			notesBase.mentions ??
			createMentionIndex({
				db: deps.db,
				store: notesBase.store,
				events: notesBase.events,
				onError: (what, error) => failed(what)(error),
			}),
	};
	if (notesOn) {
		app.addHook("onReady", async () => notes.mentions?.start());
		app.addHook("onClose", async () => notes.mentions?.stop());
		// Beside the start, not in its way.
		app.addHook("onReady", async () => {
			void reminders
				.start()
				.catch(failed("the reminders could not be started"));
		});
		app.addHook("onClose", async () => reminders.stop());
	}
	if (notesOn && notesFiles) {
		// The chosen share cannot be unmounted or removed while the notes keep their files on it.
		nasStorage.registerUser(notesShareUser(deps.db));
		const unfollow = followNotes(notes.events, notesFiles.backup);
		if (notesBind && !notesBase.bind) {
			const bind = notesBind;
			const rebind = () =>
				void bind
					.sync()
					.catch(
						failed("the Notes folder of the NAS share could not be mounted"),
					);
			// after a start, and whenever the chosen share comes back
			app.addHook("onReady", async () => {
				if (readNotesStorageSettings(deps.db).share !== null) rebind();
			});
			// Only a change INTO "mounted" asks again (see rebindWhenMounted).
			const stopWatching = rebindWhenMounted(
				nasStorage,
				() => readNotesStorageSettings(deps.db).share,
				rebind,
			);
			app.addHook("onClose", async () => stopWatching());
		}
		// Everything is looked at once after a start: unchanged notes are skipped by their hash, files that went missing come back.
		app.addHook("onReady", async () => notesFiles.backup.scheduleAll());
		// a backup that has not got through for a while is on Home, like the other failing backups
		attentionSources.push(() =>
			notesBackupAttention(notesFiles.backup, deps.clock(), deps.db),
		);
		// The last changes are written before the storage service stops (hooks run in reverse order, this one is added later).
		// Page versions follow the page backup into the storage.
		app.addHook("onReady", async () => notesFiles.copies?.start());
		app.addHook("onClose", async () => notesFiles.copies?.stop());
		// Databases have their own copy in the same storage.
		app.addHook("onReady", async () => notesFiles.databaseCopies?.start());
		app.addHook("onClose", async () => notesFiles.databaseCopies?.stop());
		const sweeper = startSweeper(notesFiles.attachments, {
			onError: (what, error) => failed(what)(error),
			// the records of deleted notes are kept 30 days
			also: () => {
				void notes.versions
					?.thin()
					.catch(failed("the old versions of pages could not be removed"));
				void notes.databases
					?.housekeeping()
					.catch(failed("the history of the databases could not be tidied"));
				notes.store.pruneDeleted(deps.clock() - 30 * 24 * 3_600_000);
			},
		});
		app.addHook("onClose", async () => {
			notes.databases?.stop();
			unfollow();
			sweeper.stop();
			await stopBackup(notesFiles.backup);
		});
	}
	/** Why the next start might end at an unlock environment that does not come up. */
	const unlockProblem = async (): Promise<string | null> => {
		if (deps.services?.preboot)
			// with the status service (mock host, and the real one too) the helper's facts decide; else the files
			return rebootBlockerFromStatus(deps.services.preboot);
		return deps.services?.statelock?.configured ? rebootBlocker() : null;
	};
	// Settings > Updates: apt through the root helper's fixed units. What updates by itself is auto-update (below).
	const updates =
		deps.services?.updates ??
		(config.features.includes("updates")
			? createUpdates({
					db: deps.db,
					helper: deps.host.helper,
					clock: deps.clock,
					machines,
					docker: dockerServices,
					onHostUpgraded: () => maintenanceRef?.vulns.hostUpgraded(),
					// a preboot host does not reboot into an unlock environment that is incomplete (the guard reads check.json itself), and no
					// host reboots while the split of /boot is half done. Wired on every host that has the status service: the answer of a plain
					// host is "no block" (and a status that cannot be read does not block it). No host reboots while a drive is being
					// set up or formatted.
					rebootGuard: async () => diskWork() ?? (await unlockProblem()),
					...(deps.services?.preboot || deps.services?.statelock?.configured
						? {
								rebootNotes: async () =>
									deps.services?.preboot
										? rebootNotesFromStatus(deps.services.preboot)
										: rebootNotes(),
							}
						: {}),
					startBlocked: () => hwcheckBlocks() ?? diskWork(),
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	if (updates) {
		attentionSources.push(() => updates.apt.attention());
		app.addHook("onReady", async () => {
			await updates.apt.start();
		});
		app.addHook("onClose", async () => {
			updates.apt.stop();
		});
	}
	// The Maintenance app: what is waiting on the host, in Debian VMs, images and neo. Built with the updates; the VM upgrade job
	// it registers runs inside this process (it needs the password in memory and the terminal driver).
	// The mock host runs a "remote" command on this machine, which `sudo ... apt-get upgrade` must never be: its VMs are pretend.
	const mockGuest =
		process.env.NEO_HOST === "mock"
			? createMockVmApt({
					sudoPassword: process.env.NEO_MOCK_VM_SUDO_PASSWORD || null,
					// the sudoers file of auto-update is "in place" unless a test says otherwise
					autoSudo: process.env.NEO_MOCK_VM_AUTO_SUDO !== "0",
					rebootMs: /^\d{1,6}$/.test(process.env.NEO_MOCK_VM_REBOOT_MS ?? "")
						? Number(process.env.NEO_MOCK_VM_REBOOT_MS)
						: undefined,
					upgradeExit: /^\d{1,3}$/.test(
						process.env.NEO_MOCK_VM_UPGRADE_EXIT ?? "",
					)
						? Number(process.env.NEO_MOCK_VM_UPGRADE_EXIT)
						: undefined,
					upgradeHalf: process.env.NEO_MOCK_VM_UPGRADE_HALF === "1",
					stepMs: /^\d{1,5}$/.test(process.env.NEO_MOCK_VM_STEP_MS ?? "")
						? Number(process.env.NEO_MOCK_VM_STEP_MS)
						: undefined,
				})
			: null;
	const maintenance =
		deps.services?.maintenance ??
		(updates
			? createMaintenance({
					...(deps.catchUp
						? {
								catchUp: {
									vulns: () => deps.catchUp?.ready("vulns") ?? true,
									changelogs: () => deps.catchUp?.ready("changelogs") ?? true,
								},
							}
						: {}),
					db: deps.db,
					clock: deps.clock,
					jobs,
					terminal: mockGuest ?? deps.host.terminal,
					machines,
					isEnrolled: (id) =>
						terminalTargets?.enrolmentOf({ id }) !== undefined,
					apt: updates.apt,
					docker: dockerServices
						? {
								driver: deps.host.docker,
								updates: dockerServices.updates,
								needsLogin: (ref) =>
									dockerServices?.registries.credentialFor(ref) != null,
							}
						: undefined,
					vulns: {
						bin: process.env.NEO_TRIVY_BIN || undefined,
						cacheDir: process.env.NEO_TRIVY_CACHE || undefined,
						tmpDir: process.env.NEO_TMP || undefined,
					},
					neo: neoUpdate,
					// what the lists call this server: the owner's name for it, else its host name
					hostname: () => new LookStore(deps.db).local().name ?? hostname(),
					onError: (what, error) => failed(what)(error),
					// The changelog reports use the Assistant's key, model and cost meter (tests bring their own address and key).
					changelogs: {
						apiKey: deps.assistant?.apiKey ?? keyFromSecrets(secrets),
						model: () => readAssistantSettings(deps.db).defaultModel,
						usage: createUsage(deps.db, deps.clock),
						...(deps.assistant?.baseURL
							? { baseURL: deps.assistant.baseURL }
							: {}),
						...(deps.assistant?.fetch ? { fetch: deps.assistant.fetch } : {}),
						...(dockerServices
							? {
									remoteLabels:
										process.env.NEO_HOST === "mock"
											? // the mock host has no registry that carries labels: an image then changed by digest only
												async () => ({})
											: (ref: string, digest: string) => {
													const c =
														dockerServices.registries.credentialFor(ref);
													return readRemoteLabels(
														ref,
														digest,
														c
															? { username: c.username, password: c.password }
															: undefined,
														{
															allowLan: c?.allowLan ?? false,
															testRegistry:
																process.env.NEO_TEST_REGISTRY === "1",
														},
													);
												},
									hostServices: async () => [
										...new Set(
											(await deps.host.docker.containers({ all: true }))
												.map((c) => c.project)
												.filter((p): p is string => p !== null),
										),
									],
								}
							: {}),
						...(stacks
							? {
									stacks: {
										async setup(name: string) {
											const row = stacks.store.byName(name);
											if (!row) return null;
											const compose = await stacks.composeGet(name);
											const env = await stacks.env.list(name);
											return {
												compose: compose.text,
												secretKeys: env.vars
													.filter((v) => v.kind === "secret")
													.map((v) => v.key),
												secretValues: stacks.env.secretValues(row),
											};
										},
									},
								}
							: {}),
					},
				})
			: undefined);
	maintenanceRef = maintenance;
	if (maintenance) {
		attentionSources.push(() => maintenance.attention());
		app.addHook("onReady", async () => maintenance.start());
		app.addHook("onClose", async () => maintenance.stop());
	}
	// Auto-update: updates stacks (and later VMs and the host) on a schedule, one run at a time through the `autoupdate.run` job.
	const autoUpdate =
		deps.services?.autoUpdate ??
		(updates
			? createAutoUpdate({
					gate: scheduleGate(
						() => deps.catchUp?.ready("autoupdate") ?? true,
						hwcheckHolds,
					),
					db: deps.db,
					clock: deps.clock,
					jobs,
					updates,
					maintenance,
					// the host run of this box shuts down and starts machines of this box only; the safety snapshot reads UEFI and TPM
					// state through this box's helper
					machines: machines && thisBoxOnly(machines),
					...(maintenance?.exec
						? {
								vm: {
									user: (machineId: string) =>
										terminalTargets?.enrolmentOf({ id: machineId })?.user ??
										null,
									exec: maintenance.exec,
									...(machinesOn
										? {
												safety: {
													// on the mock host a snapshot remembers the pretend guest and a revert puts it back
													driver: mockGuest
														? linkGuest(deps.host.vm, mockGuest)
														: deps.host.vm,
													...(backups
														? {
																backups: safetyBackups(backups),
															}
														: {}),
													dataKey: deps.dataKey ?? null,
												},
											}
										: {}),
								},
							}
						: {}),
					helper: deps.host.helper,
					packageRun: async () => {
						const facts = await deps.host.opsFacts?.();
						return (
							facts?.runs?.find((run) => run.unit.startsWith("apt-daily"))
								?.text ?? null
						);
					},
					// Auto-update never reboots by itself on an encrypted host (it waits for the password), nor while an encryption of the
					// system disk is armed or the split of /boot is half done. Asked every time, so neither needs a restart of neod.
					...(deps.services?.statelock || deps.services?.preboot
						? {
								stateLocked: () =>
									deps.services?.statelock?.configured === true ||
									deps.services?.preboot?.rebootWaits() === true,
								// Right before an automatic reboot the state is read again: neo-preboot arms a request with no call to
								// neod, so the answer of the last poll (up to a minute old) may be stale.
								stateLockedFresh: async () => {
									if (deps.services?.statelock?.configured === true)
										return true;
									const preboot = deps.services?.preboot;
									if (!preboot) return false;
									try {
										await preboot.status({ fresh: true });
									} catch {
										// not readable: the last answer decides, as the reboot guard does for a host without preboot.conf
									}
									return preboot.rebootWaits();
								},
							}
						: {}),
					...(neoUpdate
						? {
								neoUpdateRunning: async () =>
									(await neoUpdate.state()).active !== null,
							}
						: {}),
					stacks,
					docker: dockerServices
						? { driver: deps.host.docker, services: dockerServices }
						: undefined,
					dockerBackups,
					imageProjects,
					onError: (what, error) => failed(what)(error),
				})
			: undefined);
	if (autoUpdate) {
		attentionSources.push(() => autoUpdate.attention());
		// settling and the move of the old settings read the stacks; the first tick still comes only after both
		app.addHook("onReady", async () =>
			waitAMoment(
				() => autoUpdate.start(),
				failed("auto-update could not start"),
			),
		);
		app.addHook("onClose", async () => autoUpdate.stop());
	}
	// The Activity app: samples the cgroups, Docker and libvirt, keeps the history in `activity_sample` and the timeline in
	// `activity_event`. Built only with the feature; `deps.services.activity` replaces it (tests).
	const activityWiring =
		deps.services?.activity === undefined &&
		config.features.includes("activity")
			? createActivity({
					db: deps.db,
					host: deps.host,
					metrics,
					docker: dockerOn,
					machines: machinesOn,
					version: config.version,
					clock: deps.clock,
					onError: failed("activity sample failed"),
				})
			: undefined;
	app.addHook("onReady", async () => activityWiring?.start());
	app.addHook("onClose", async () => activityWiring?.stop());
	const activityService = deps.services?.activity ?? activityWiring?.service;
	// The process lists that are open, per session: one limit for this server's and the boxes'.
	const processLists = new Map<string, number>();
	// The process overview (Activity > Processes): looks at the processes for as long as the app runs.
	const processOverview =
		deps.services?.processOverview ??
		(config.features.includes("activity")
			? createProcessOverview({
					host: deps.host,
					docker: dockerOn,
					storage,
					activity: activityService,
					db: deps.db,
					perSession: processLists,
					clock: deps.clock,
					onError: failed("the process overview failed"),
				})
			: undefined);
	app.addHook("onReady", async () => processOverview?.start());
	app.addHook("onClose", async () => processOverview?.stop());
	// Its recorder keeps the process history at 7 days; without the feature this does, for what was recorded before.
	if (!config.features.includes("activity")) {
		const history = createHistoryKeeper({
			db: deps.db,
			clock: deps.clock,
			onError: failed("the process history could not be pruned"),
		});
		app.addHook("onReady", async () => history.start());
		app.addHook("onClose", async () => history.stop());
	}
	// The connectivity monitor (activity spec, component 4): probes the owner's targets, records outages, feeds Home's attention list.
	const connectivity =
		deps.services?.connectivity ??
		(config.features.includes("activity")
			? createConnectivity(
					{
						db: deps.db,
						clock: deps.clock,
						host: deps.host,
						storage,
						cloudflare: () => cloudflare,
						onError: (what, error) => failed(what)(error),
					},
					{
						...deps.connectivity,
						// outages reach the Activity events timeline (a test may bring its own sink)
						events:
							deps.connectivity?.events ??
							(activityService
								? activityEventSink(activityService.events)
								: undefined),
					},
				)
			: undefined);
	if (connectivity) {
		attentionSources.push(() => connectivity.service.attention());
		app.addHook("onReady", async () => connectivity.start());
		app.addHook("onClose", async () => connectivity.stop());
	}
	// The speed test (Network › Speed): scheduled and manual runs against Cloudflare's edge. It waits for the catch-up gate after a
	// start and skips a scheduled run while the connectivity monitor says the internet is down.
	const speedtest =
		deps.services?.speedtest ??
		(config.features.includes("activity")
			? createSpeedtest(
					{
						db: deps.db,
						clock: deps.clock,
						internet: () => connectivity?.service.internetState(),
						gate: () => deps.catchUp?.ready("speedtest") ?? true,
						onError: (what, error) => failed(what)(error),
					},
					deps.speedtest,
				)
			: undefined);
	if (speedtest) {
		app.addHook("onReady", async () => speedtest.start());
		app.addHook("onClose", async () => speedtest.stop());
	}
	// The Network tab (who talks to what): the parser child, the store and the API. It starts only when the owner turned it on.
	// Built with the feature `activity`; `deps.services.netflows` replaces it (tests).
	const netflowsWiring =
		deps.services?.netflows === undefined &&
		config.features.includes("activity")
			? createNetflows({
					db: deps.db,
					host: deps.host,
					clock: deps.clock,
					gateway: gateway ?? undefined,
					jobs,
					docker: dockerOn,
					machines: machinesOn,
					tunnelPort: Number(
						process.env.NEO_CADDY_TUNNEL_PORT ?? TUNNEL_DEFAULT_PORT,
					),
					// e2e only (the wiring uses them on the mock host alone): test databases, and a learning period of seconds
					geoipDir: deps.netflowsTest?.geoipDir,
					learningMs: deps.netflowsTest?.learningMs,
					onError: failed("network flows failed"),
				})
			: undefined;
	const netflowsService = deps.services?.netflows ?? netflowsWiring?.service;
	if (netflowsService) {
		attentionSources.push(() => netflowsService.attention());
		app.addHook("onReady", async () => netflowsWiring?.start());
		app.addHook("onClose", async () => netflowsWiring?.stop());
	}
	// The Network app's LAN devices: the ARP table and a sweep of UDP datagrams, presence, names, new-device alerts and
	// Wake-on-LAN. Built with the feature `activity`; `deps.services.lan` replaces it (tests). Traffic's MAC sightings feed it.
	const lan =
		deps.services?.lan ??
		(config.features.includes("activity")
			? createLan(
					{
						db: deps.db,
						host: deps.host,
						clock: deps.clock,
						netflows: netflowsService,
						machines,
						onError: (what, error) => failed(what)(error),
					},
					deps.lan,
				)
			: undefined);
	if (lan) {
		attentionSources.push(() => lan.service.attention());
		app.addHook("onReady", async () => lan.start());
		app.addHook("onClose", async () => lan.stop());
	}
	// Boxes: the second servers this panel runs (one ssh connection each, kept while the box is stored) and the adding of one.
	// With none adopted it holds a timer and no connection. Built with the feature `settings`; `deps.services.boxes` replaces it (tests).
	const expectations = new BoxExpectations(deps.db, deps.clock);
	const boxesParts = deps.services?.boxes
		? undefined
		: config.features.includes("settings")
			? createBoxes(
					{
						db: deps.db,
						secrets,
						host: deps.host,
						clock: deps.clock,
						policy,
						port: config.port ?? 8080,
						version: config.version,
						lan,
						log: app.log,
						apps:
							stacks && !deps.services?.stacks
								? {
										on: (id) => stacks.countOn(id),
										busy: (id, away) => stacks.changingOn(id, away),
										forget: (id) => stacks.forgetBox(id),
									}
								: undefined,
						movesOn: machines
							? (id) =>
									machines.originals
										.list()
										.filter((r) => r.fromBox === id || r.toBox === id)
										.map((r) => ({ name: r.name, kept: r.state === "kept" }))
							: undefined,
						expected: expectations,
						machineWork: (id) => {
							const kinds = jobs.activeOn(id as BoxId).map((job) => job.kind);
							if (kinds.includes("vm.backup")) return "backup";
							if (kinds.includes("vm.restore")) return "restore";
							if (kinds.includes("machine.move")) return "move";
							return kinds.includes("disk.scan") ? "scan" : null;
						},
					},
					deps.boxes,
				)
			: undefined;
	const boxes = deps.services?.boxes ?? boxesParts?.service;
	if (boxes) boxCredentials = (ids) => boxes.credentialsFor(ids);
	if (boxes) attentionSources.push(() => boxes.attention());
	// Deploys that a unit on another box does are followed here: at the start, and whenever a box comes back.
	if (boxes && stacks && !deps.services?.stacks) {
		boxViews = () => boxes.list();
		const remote = new RemoteJobs({
			db: deps.db,
			jobs,
			boxes: stackBoxes,
			secretsOf: (row) => {
				const images = (
					stacks.store.latestRevision(row.id)?.composeText ?? ""
				).matchAll(/image:\s*["']?([^\s"']+)/g);
				const logins = registryLogins(
					new Registries(deps.db, secrets, deps.clock),
					[...images].map((m) => m[1] as string),
				);
				return [
					...stacks.env.secretValues(row),
					...logins.map((l) => l.password),
				];
			},
			clock: deps.clock,
			onError: failed("following a deploy on a box failed"),
		});
		jobs.setFollower(remote);
		attentionSources.push(() => remote.attention());
		const offBoxes = boxes.onChange(() => {
			for (const box of boxes.list())
				if (box.id !== "local") void remote.boxChanged(box.id);
		});
		app.addHook("onReady", async () => remote.startup());
		app.addHook("onClose", async () => {
			offBoxes();
			remote.stop();
		});
	}
	// A box is a terminal target next to this host (and the machines): the driver resolves its id through the boxes. Switching its
	// terminal off closes the open ones; removing the box ends its sessions.
	if (boxes && terminalOn) {
		boxTerminal = new BoxTerminalTargets({ source: boxes, secrets });
		deps.host.terminal.useResolver?.(
			new TerminalResolvers(terminalTargets, boxTerminal),
		);
		boxes.onTerminalOff((id, why) =>
			why === "removed" ? terminal.endTarget(id) : terminal.closeTarget(id),
		);
	}
	// Saved ssh servers (Terminal > Servers) are terminal targets as well, next to everything above.
	// which saved servers have "VS Code" switched on: their key lines also allow forwarding
	const vscodeSwitches = new VsCodeSwitches(deps.db, deps.clock);
	const sshServers =
		terminalOn && deps.host.sshServers
			? wireSshServers({
					db: deps.db,
					secrets,
					dataKey: deps.dataKey,
					clock: deps.clock,
					driver: deps.host.sshServers,
					// a change that lets the sessions go ends the files' connection too
					sessions: () => ({
						list: () => terminal.list(),
						endTarget: (target) => {
							serverFiles?.drop(target);
							claudeServers?.drop(target);
							vscodeServers?.drop(target);
							terminal.endTarget(target);
							deps.host.terminal.resetServer?.(target);
						},
						closeTarget: (target) => {
							serverFiles?.drop(target);
							claudeServers?.drop(target);
							vscodeServers?.drop(target);
							terminal.closeTarget(target);
							deps.host.terminal.resetServer?.(target);
						},
						endKept: (target) => terminal.endKept(target),
						askAgain: (target) => terminal.askAgain(target),
						// a server behind a changed jump host, or one with another sign-in: the terminals stay, what was held open
						// or allowed for the old way ends, also when only VS Code holds the connection
						anotherWay: (target) => {
							serverFiles?.drop(target);
							claudeServers?.drop(target);
							vscodeServers?.drop(target);
							deps.host.terminal.resetServer?.(target);
							// takes the new way up at once, so that no later look ends what began on it
							claudeServers?.reconcile();
						},
					}),
					vscode: {
						forwards: (id) =>
							config.features.includes("vscode") && vscodeSwitches.on(id),
						beforeRemove: async (row, who) =>
							(await vscodeServers?.removing(row, who)) ?? null,
					},
				})
			: undefined;
	if (sshServers) {
		serverTargets = sshServers.targets;
		if (config.features.includes("terminal.servers")) {
			serverFiles = new ServerFiles({
				store: sshServers.store,
				registry: terminal,
				driver: () => deps.host.terminal,
				maxUploadBytes: deps.files?.maxUploadBytes,
			});
			const files = serverFiles;
			app.addHook("onClose", async () => files.close());
		}
		deps.host.terminal.useResolver?.(
			new TerminalResolvers(terminalTargets, boxTerminal, serverTargets),
		);
		// "VS Code" on saved servers, off until the owner switches it on for one.
		if (deps.host.terminal.runScript) {
			const { store, service } = sshServers;
			vscodeServers = new VsCodeServers({
				db: deps.db,
				clock: deps.clock,
				switches: vscodeSwitches,
				store,
				driver: () => deps.host.terminal,
				keys: () => service,
				vscode: () => vscode,
				sessions: () => terminal.list(),
			});
		}
		// Claude Code on saved servers, off until the owner switches it on for one.
		if (deps.host.terminal.spawnServerScript) {
			const created = new ClaudeServers({
				db: deps.db,
				clock: deps.clock,
				store: sshServers.store,
				connections: sshServers.connections,
				driver: () => deps.host.terminal,
				sessions: () => terminal.list(),
				...(claudeApprovals ? { approvals: claudeApprovals } : {}),
				answered: serverAnswered,
			});
			claudeServers = created;
			app.addHook("onReady", async () => created.start());
			app.addHook("onClose", async () => created.stop());
		}
	}
	if (boxesParts) {
		app.addHook("onReady", async () => boxesParts.start());
		app.addHook("onClose", async () => boxesParts.stop());
	}
	// What a job left on a box after a broken connection (a half-copied volume, a machine whose undo could not run) is removed when the box
	// answers again. Started after the jobs have settled their rows, so that a job that is still running keeps what it has.
	const boxStore = new BoxStore(deps.db);
	terminalBoxName = (id) => boxStore.get(id)?.name;
	const leftovers = new BoxLeftovers({
		db: deps.db,
		clock: deps.clock,
		vm: deps.host.vm,
		jobsRoot: jobsConfig.root,
		jobs,
		boxExists: (id) => boxStore.get(id) !== undefined,
		boxName: (id) => boxStore.get(id)?.name,
		isKept: (box, pool, volume) =>
			machines?.originals.isKept(box, pool, volume) ?? false,
		keepFirmware: (box, name, uuid) =>
			keepFirmware(helperOn(deps.host.vm, deps.host.helper, box), uuid, [name]),
		log: (message) => app.log.warn({}, message),
	});
	jobs.onSettled((view) => leftovers.collect(view.id));
	// what is known about half-written library images is settled when a job ends, and what a job found in an image is kept
	jobs.onSettled((view, params) => {
		try {
			recordAfterJob(deps.db, view, params, deps.clock());
		} catch (error) {
			app.log.warn({ error }, "what was found in an image was not kept");
		}
		void imagesAfterJob(
			deps.db,
			jobs,
			deps.clock(),
			async ({ box, name }) =>
				(
					await vmOn(deps.host.vm, box).volumes("neo-iso", { refresh: true })
				).some((v) => v.name === name),
			view,
			params,
		).catch((error: unknown) =>
			app.log.warn({ error }, "the image records were not settled"),
		);
	});
	attentionSources.push(() => leftovers.attention());
	if (firstStarts) attentionSources.push(() => firstStarts.attention());
	// Moving a machine to the other box: the two job kinds, what the router needs, and the recovery of a move whose job is gone (a
	// restart of the panel, a box that was away). Looked at after the jobs have settled their rows.
	const moves: Moves | undefined =
		machines && (boxes || deps.services?.moves)
			? (deps.services?.moves ??
				createMoves({
					db: deps.db,
					clock: deps.clock,
					host: deps.host,
					machines,
					jobs,
					boxes,
					backups,
					firstStarts,
					log: (message) => app.log.warn({}, message),
				}))
			: undefined;
	if (moves) {
		attentionSources.push(() => moves.attention());
		app.addHook("onReady", async () => moves.recovery.start());
		app.addHook("onClose", async () => moves.recovery.stop());
	}
	// Moving one disk of a machine to another place of this server. A move that was cut off is settled by what libvirt says.
	const diskMoves = machines
		? new DiskMoves({
				db: deps.db,
				clock: deps.clock,
				driver: deps.host.vm,
				helper: deps.host.helper,
				machines,
				jobs,
				keepOldDisk: async ({ pool, volume }) =>
					backups?.keepOldDisk("local", pool, volume),
				recordOldDisks: async (machine, disks) => {
					if (!backups) return false;
					await backups.recordOldDisks("local", machine, disks, {
						manual: true,
					});
					return true;
				},
				onError: (what, error) => failed(what)(error),
			})
		: undefined;
	if (diskMoves) {
		jobs.register(createDiskMoveJob(() => diskMoves) as JobImpl<unknown>);
		app.addHook("onReady", async () => diskMoves.start());
		app.addHook("onClose", async () => diskMoves.stop());
	}
	// Memory a guest frees goes back to the host: the machines that were there before get it in their saved definition.
	const freedMemory = machines
		? new FreedMemory({
				driver: deps.host.vm,
				machines,
				holds: heldElsewhere({
					originals: machines.originals,
					jobs,
					backups,
					diskMoves,
				}),
				clock: deps.clock,
				log: (line) => app.log.info({}, line),
				onError: (what, error) => failed(what)(error),
			})
		: undefined;
	app.addHook("onReady", async () => freedMemory?.start());
	app.addHook("onClose", async () => freedMemory?.stop());
	// The folder walks of the start (not a hook: no request can reach them); `main.ts` calls this once the app listens.
	app.decorate("runStartup", () =>
		runStartup({
			jobs,
			leftovers,
			onError: failed("a start-up walk over the job folders failed"),
		}),
	);
	app.addHook("onReady", async () => leftovers.start());
	app.addHook("onClose", async () => leftovers.stop());
	// The hardware check of a box: one fixed unit per box (through the helper, here or through the agent), the history of its runs.
	// Built with the feature `settings`; `deps.services.hwcheck` replaces it (tests). A check that was running is looked up again.
	const hwcheckParts =
		!deps.services?.hwcheck && config.features.includes("settings")
			? createHwcheck({
					db: deps.db,
					host: deps.host,
					clock: deps.clock,
					jobs,
					boxes,
					diskWork,
					onError: (what, error) => failed(what)(error),
				})
			: undefined;
	const hwcheck = deps.services?.hwcheck ?? hwcheckParts?.service;
	hwcheckService = hwcheck;
	// no heavy job starts on this box while a check runs here (whoever starts it: the owner, a schedule, another service)
	jobs.addStartGuard(hwcheckJobGuard(hwcheck));
	// a check that hangs in a program that cannot be stopped is on Home's list (it no longer holds anything back)
	if (hwcheck) attentionSources.push(() => hwcheck.attention());
	if (hwcheckParts) {
		app.addHook("onReady", async () => hwcheckParts.start());
		app.addHook("onClose", async () => hwcheckParts.stop());
	}
	const diskBlocked = (): string | null => {
		if (neoUpdate?.underWay())
			return "neod is being updated. Wait until that is done.";
		// a drive operation is not begun once neod is about to restart: its answer would be lost
		if (restartGate.holding()) return restartGate.reason();
		return hwcheckBlocks()?.replace(/^busy: a/, "A") ?? null;
	};
	// The Disk app: the stored scans, the `disk.scan` job (registered here with its dependencies, replacing the placeholder of
	// `JOB_KINDS`) and the nightly schedule at 04:00. Always on: it needs only the helper, and a host without one answers
	// UNAVAILABLE on the first scan.
	const activityOfBoxes = () => deps.services?.boxActivity ?? boxActivity;
	const disk = createDisk({
		gate: scheduleGate(() => deps.catchUp?.ready("disk") ?? true, hwcheckHolds),
		db: deps.db,
		host: deps.host,
		jobs,
		storage,
		// what a second box says of its file systems comes with its Activity; without that feature the Disk app is about this server
		boxes: {
			list: () => activityOfBoxes()?.list() ?? [],
			filesystems: (box) => {
				const activity = activityOfBoxes();
				if (!activity) throw new NeoError("NOT_FOUND", "There is no such box");
				return activity.filesystems(box);
			},
			measured: (box) => hwcheck?.isRunning(box) ?? false,
		},
		scanOnBox: async (box, root, opts) => {
			const source = boxesParts?.service;
			const name = source?.list().find((b) => b.id === box)?.name;
			if (!source || name === undefined)
				throw new NeoError("NOT_FOUND", "There is no such box");
			return await scanOnBox(source.connection(box), root, { ...opts, name });
		},
		listed: boxesParts?.service,
		clock: deps.clock,
		roots: {
			stacks: "/srv/stacks",
			dockerRoot: "/var/lib/docker",
			dataDir: "/var/lib/neo",
			backupCache: process.env.NEO_RESTIC_CACHE ?? "/var/lib/neo/restic-cache",
			notesDir: deps.notes?.dir,
		},
		stacks: stacks
			? {
					list: () => stacks.list(),
					get: async (name) => {
						const detail = await stacks.get(name);
						const row = stacks.store.byName(name);
						return detail
							? {
									projectDir: detail.projectDir,
									...(row
										? { composeDir: stacks.layoutOf(row).composeDir }
										: {}),
								}
							: null;
					},
					composeGet: (name) => stacks.composeGet(name),
				}
			: undefined,
		dockerStores: () => dockerStore?.folders() ?? [],
		features: { docker: dockerOn, machines: machinesOn },
		log: (line) => app.log.info(line),
		onError: (what, error) => failed(what)(error),
		override: deps.services?.disk,
		blocked: diskBlocked,
	});
	dataDisks = disk.parts.data;
	// Docker's images on another disk, and the hold on what asks Docker while they are moved or their disk is away
	if (dockerOn && !deps.services?.disk) {
		dockerStore = createDockerStore({
			db: deps.db,
			host: deps.host,
			jobs,
			disks: () => dataDisks,
			stacks: () =>
				stacks && {
					names: () => stacks.deployedHere(),
					makeAgain: (name, how) => stacks.makeAgain(name, how),
				},
			filesystems: () => disk.parts.service.filesystems("local"),
			reservePercent,
			rooms,
			blocked: diskBlocked,
			clock: deps.clock,
			log: (line) => app.log.info(line),
			onError: (what, error) => failed(what)(error),
		});
		const store = dockerStore;
		disk.parts.dockerStore = store;
		dataDisks.registerUser(store);
		attentionSources.push(() => store.attention());
		app.addHook("onReady", async () => store.start());
		app.addHook("onClose", async () => store.stop());
	}
	if (stackDiskUse) dataDisks.registerUser(stackDiskUse);
	if (machinePlaces) dataDisks.registerUser(machinePlaces);
	attentionSources.push((reader) => disk.parts.attention.attention(reader));
	// A move of the system to another disk: "finish the move", "the old disk can be erased", a record that cannot be read.
	const systemMove = new SystemMoveWatch({
		helper: deps.host.helper,
		hasRecord: deps.systemMoveRecord,
		onError: (what, error) => failed(what)(error),
		regional: () => readDesktopPrefs(deps.db).regional,
	});
	attentionSources.push(() => systemMove.attention());
	app.addHook("onReady", async () => systemMove.start());
	app.addHook("onClose", async () => systemMove.stop());
	// Who reads and writes how much (Disk > Drives, Activity > Disk use): one look a minute at this server and each box.
	const diskUse = createDiskUse({
		db: deps.db,
		host: deps.host,
		// the box service itself, not a stand-in a test puts in its place
		boxes: boxesParts?.service,
		clock: deps.clock,
		log: (line) => app.log.warn(line),
		onError: (what, error) => failed(what)(error),
	});
	app.addHook("onReady", async () => diskUse.start());
	app.addHook("onClose", async () => diskUse.stop());
	// Activity of the second boxes: one service per box, fed over the connection that is open anyway.
	const boxSource = boxesParts?.service;
	const historyStayed = failed("removing the history of a removed box failed");
	const boxActivity =
		boxSource && config.features.includes("activity")
			? new BoxActivity({
					db: deps.db,
					boxes: boxSource,
					clock: deps.clock,
					regional: () => readDesktopPrefs(deps.db).regional,
					processes: { perSession: processLists },
					onError: failed("reading a box failed"),
					onForgetError: historyStayed,
				})
			: undefined;
	app.addHook("onReady", async () => boxActivity?.start());
	app.addHook("onClose", async () => boxActivity?.stop());
	// After the Activity of the boxes: until that has started the Disk app knows of no box, and what grew on one would be missing on
	// Home until its next scan.
	app.addHook("onReady", async () => disk.start());
	app.addHook("onClose", async () => disk.stop());
	if (boxActivity)
		attentionSources.push((reader) => boxActivity.attention(reader));
	// Without the feature nothing else would remove what was saved about a box that is removed.
	if (boxSource && !boxActivity) {
		const forgetter = new BoxForgetter({
			db: deps.db,
			boxes: boxSource,
			onError: historyStayed,
		});
		app.addHook("onReady", async () => forgetter.follow());
		app.addHook("onClose", async () => forgetter.stop());
	}
	// The health of the drives (Disk > Drives), of this box and of the boxes. Always on, like the Disk app.
	const driveHealth =
		deps.services?.driveHealth ??
		createDriveHealth({
			db: deps.db,
			local: deps.host.helper,
			counts: diskUse.service,
			boxes,
			clock: deps.clock,
			serverName: () => new LookStore(deps.db).local().name ?? hostname(),
			// the mock host (development, end-to-end specs) does not make anyone wait three minutes
			...(process.env.NEO_HOST === "mock" ? { firstAfterMs: 2000 } : {}),
			onError: (what, error) => failed(what)(error),
		});
	attentionSources.push(() => driveHealth.attention());
	app.addHook("onReady", async () => driveHealth.start());
	app.addHook("onClose", async () => driveHealth.stop());
	// The data disks: one item each, and messages for what Home says of them and of the drives' health.
	const dataDiskItems = () =>
		dataDiskAttention(
			dataDisks?.seenNow() ?? [],
			storageWatch?.waitingByDisk() ?? new Map(),
		);
	attentionSources.push(dataDiskItems, () =>
		dataDiskKeyAttention(dataDisks?.seenNow() ?? []),
	);
	const diskNotify = attachDiskNotify({
		items: () => [...driveHealth.attention(), ...dataDiskItems()],
		notify,
		clock: deps.clock,
		onError: (what, error) => failed(what)(error),
	});
	app.addHook("onClose", async () => diskNotify.detach());
	// neo Drop: the history, devices, uploads and the Drop folder. Always on (a NAS target needs the storage service).
	const tellDownloaded = createDownloadedNotice({
		notify,
		clock: deps.clock,
		log: (message, detail) => app.log.error(detail, message),
	});
	const drop = createDrop({
		db: deps.db,
		onDownloaded: (link) => void tellDownloaded(link),
		auth: deps.auth,
		storage,
		disks: dropOnDisks({
			disks: () => dataDisks,
			helper: deps.host.helper,
			clock: deps.clock,
			mockRoot: deps.drop?.mockDisks,
		}),
		clock: deps.clock,
		secrets,
		root: deps.drop?.dir ?? join(tmpdir(), `neo-drop-${process.pid}`),
		stateLockConf: deps.drop?.stateLockConf,
		files: deps.drop?.confined
			? {
					runDir: deps.drop.runDir,
					restart: () => deps.host.units.restart(FILES_UNIT),
				}
			: undefined,
		override: deps.services?.drop,
		held: restartHolds,
		log: (message, detail) => app.log.error(detail, message),
	});
	dataDisks?.registerUser(
		dropDiskUse({
			target: () => readDropSettings(deps.db).target,
			disks: () => dataDisks,
			letGo: () => drop.storage.letGo(),
		}),
	);
	// The hourly clean-up of Drop (expired guest items, stale uploads): one run at start, then every hour.
	app.addHook("onReady", async () => {
		drop.cleanup.start();
		drop.rooms.start();
	});
	app.addHook("onClose", async () => {
		drop.cleanup.stop();
		drop.rooms.stop();
		await drop.storage.close();
	});
	// The socket the public service (neo-drop-public) talks to: guests' links and uploads, nothing of the panel. Only where a
	// socket is configured (the real host's installer, or a development setup that runs the public service).
	if (deps.drop?.apiSocket) {
		const apiSocket = deps.drop.apiSocket;
		const internal = createInternalApi({
			db: deps.db,
			links: drop.links,
			rooms: drop.rooms,
			uploads: drop.uploads,
			storage: drop.storage,
			settings: () => readDropSettings(deps.db),
			away: () => dropAway(readDropSettings(deps.db).target, dataDisks),
			clock: deps.clock,
		});
		// A socket that cannot be made (the runtime folder is missing and /run is read-only) costs the public side of Drop
		// only: neo itself, and the panel, must still start.
		app.addHook("onReady", async () => {
			try {
				await listenDropSocket(internal, apiSocket);
			} catch (error) {
				app.log.error(
					{ err: error, socket: apiSocket },
					"neod Drop: the internal socket cannot be made, so public links and rooms are unavailable",
				);
			}
		});
		app.addHook("onClose", async () => internal.close());
	}
	// TV versions for Jellyfin stacks: the stored scan, the three `media.*` jobs (registered here with their dependencies) and the
	// service of the `media.*` router. Needs the stacks (and so Docker). Rows a stopped neo left queued are reset at start-up.
	const mediaWiring =
		!deps.services?.media && stacks
			? createMedia({
					db: deps.db,
					host: deps.host,
					jobs,
					stacks,
					nas: nasStorage,
					clock: deps.clock,
					onError: (what, error) => failed(what)(error),
				})
			: undefined;
	if (mediaWiring) {
		const wired = mediaWiring;
		// the containers a stopped neod left behind are removed through Docker
		app.addHook("onReady", async () =>
			waitAMoment(() => wired.start(), failed("media could not start")),
		);
		app.addHook("onClose", async () => wired.stop());
	}
	// API tokens (MCP access): the table and the check of a token session. Always on; /mcp itself needs the Assistant's tools.
	const apiTokens =
		deps.services?.apiTokens ?? createTokenService(deps.db, deps.clock);
	attentionSources.push(() => tokenAttention(apiTokens, deps.clock()));
	// Memory: nothing of it exists while the feature is off.
	const memory = wireMemory(
		config.features.includes("memory"),
		deps.memory?.dir,
		{
			db: deps.db,
			secrets,
			tokens: apiTokens,
			clock: deps.clock,
			nas: nasStorage,
			jobs,
			...(deps.files && { files: deps.files }),
			...(notesOn && {
				pageNotes: {
					store: notes.store,
					events: notes.events,
					live: () => notes.live,
					files: notes.files,
				},
			}),
			...(deps.memory?.fetch && { githubFetch: deps.memory.fetch }),
			nasBind: deps.memory?.nasBind
				? createMemoryNasBind(deps.host.helper)
				: undefined,
			log: (message, detail) => app.log.warn(detail ?? {}, message),
			...memoryIndexOf(deps),
			// facts are drawn with the Assistant's key and counted on its meter
			draw: {
				apiKey: deps.assistant?.apiKey ?? keyFromSecrets(secrets),
				usage: createUsage(deps.db, deps.clock),
				baseURL: deps.assistant?.baseURL,
				fetch: deps.assistant?.fetch,
				model: deps.memory?.mockDraw
					? createMockDrawModel(() => readDrawSettings(deps.db))
					: undefined,
			},
			holds: hwcheckHolds,
		},
	);
	if (memory) attentionSources.push(() => memory.attention());
	// The unlock log of the encrypted state (main.ts makes the service on every real host): Home hears of failed tries. Every piece below
	// asks `unlockLog.configured` when it works, so a host that gets its preboot.conf while neod runs is covered without a restart, and a
	// plain host does nothing (an import that returns at once, a check that is not run, an item that is not made).
	const unlockLog = deps.services?.statelock;
	const preboot = deps.services?.preboot;
	if (unlockLog) {
		attentionSources.push(() => unlockLog.attention());
		let unlockTimer: NodeJS.Timeout | undefined;
		const importUnlock = () =>
			unlockLog
				.importAttempts()
				.catch(() => app.log.warn("the unlock attempts could not be read"));
		app.addHook("onReady", async () => {
			await importUnlock();
			unlockTimer = setInterval(importUnlock, 10 * 60_000);
			unlockTimer.unref();
		});
		app.addHook("onClose", async () => clearInterval(unlockTimer));
		// What would lock the owner out after a reboot (ssh keys, sshd settings, the lock page's certificate): the helper checks it
		// read-only, a minute after neo starts and every few hours; Home shows a warning for as long as it names a problem (review m8).
		// A preboot host asks another question (the pinned image passes the check and an ssh key feeds it), from the helper's status.
		const lockout = new LockoutWatch({
			enabled: () => unlockLog.configured,
			check: (args) =>
				preboot?.enabled
					? prebootLockoutCheck(preboot)()
					: deps.host.helper.call("statelock.lockout.check", args),
			needsLogin: () => !preboot?.enabled,
			login: () => process.env.NEO_LOGIN_USER || undefined,
			addresses: async () =>
				(
					await Promise.all([
						deps.host.addresses.lan().catch(() => null),
						deps.host.addresses.tailscale().catch(() => null),
					])
				).filter((a): a is string => a !== null),
			log: { warn: (o, m) => app.log.warn(o, m) },
		});
		attentionSources.push(() => lockout.attention());
		app.addHook("onReady", async () => lockout.start());
		app.addHook("onClose", async () => lockout.stop());
		// The backup of the disk's LUKS header on the NAS: Home asks for one while a keyslot change left none, or the share holds none.
		const headerWatch = new HeaderBackupWatch({
			mount: async () =>
				(await dockerBackups?.settings())?.target?.mount ?? null,
			copies: async (mount) => (await listHeaderBackups(mount)).copies.length,
			enabled: () => unlockLog.configured,
			pending: () =>
				access(
					headerPendingPath(process.env.NEO_DB ?? "/var/lib/neo/neo.db"),
				).then(
					() => true,
					() => false,
				),
			shareHasFiles: async (mount) =>
				(await readdir(join(MOUNT_ROOT, mount)).catch(() => [])).length > 0,
			log: { warn: (o, m) => app.log.warn(o, m) },
		});
		attentionSources.push(() => headerWatch.attention());
		app.addHook("onReady", async () => headerWatch.start());
		app.addHook("onClose", async () => headerWatch.stop());
	}
	if (preboot) {
		// Home: the incomplete unlock environment, the progress of an encryption pass, the recovery key that was not written down, and the
		// steps that come before a preboot.conf exists (an armed request, a refusal, a split of /boot that is not finished). The service
		// asks the helper only when the host is encrypted or is a real host that may have such a step (`watch`).
		attentionSources.push(() => preboot.attention());
		// After "Rebuild now" the answer of before (the kept one, up to ten seconds old) is wrong: the card, the reboot guard and Home read again.
		const stopWatching = jobs.onSettled((view) => {
			if (view.kind !== "preboot.refresh") return;
			preboot.invalidate();
			void preboot.status({ fresh: true }).catch(() => {});
		});
		app.addHook("onClose", async () => stopWatching());
		app.addHook("onReady", async () => preboot.start());
		app.addHook("onClose", async () => preboot.stop());
	}
	// Stack icons (Docker app): the owner's picture, else the App Store's, else the web page's.
	let stackIcons = deps.services?.stackIcons;
	if (stacks && !stackIcons) {
		stackIcons = new StackIcons({
			db: deps.db,
			clock: deps.clock,
			store: storeIconSource(() => catalog),
			web: webIconSource({
				routes: () => gateway?.routes() ?? [],
				icons: () =>
					config.features.includes("desktop") &&
					config.features.includes("desktop.services")
						? desktop?.icons
						: undefined,
			}),
		});
		wireStackIcons(stacks, stackIcons);
	}
	// It stays on a data disk, and out of what neod keeps on one.
	deps.files?.fenceDisks(() => dataDisks?.fences() ?? []);
	// The file browser leaves a share that does not answer alone, whatever asks it (files/places.ts).
	if (storage) deps.files?.avoidFrom(() => silentFolders(storage.known()));
	// What "Where things are" reads: the settings, the shares, the stack folders, the login user's home and the machines' disks.
	const storageWhere =
		deps.services?.storageWhere ??
		(storage
			? async (o?: {
					home?: string;
					definitions?: boolean;
				}): Promise<WhereDeps> => ({
					db: deps.db,
					storage,
					env: {
						stacksRoot: stackRoots.projects,
						stacksState: stackRoots.state,
						loginHome:
							o?.home ??
							(deps.files
								? await deps.files.home().then(
										(h) => h.home,
										() => null,
									)
								: null),
					},
					machines: machines
						? {
								list: async () => {
									let asked:
										| ReturnType<typeof machines.driver.pools>
										| undefined;
									const pools = () => {
										asked ??= machines.driver.pools();
										return asked;
									};
									return Promise.all(
										machines
											// the disks of a machine on another box are paths of that box, not of this one
											.list()
											.filter((m) => m.box === "local")
											.map(async (m) => ({
												name: m.name,
												uuid: m.id,
												...(o?.definitions
													? await machinePaths(
															parseDomainXml(
																await machines.driver.dumpXml(m.name),
															),
															pools,
														)
													: {
															disks: (await machines.get(m.name)).disks.map(
																(d) => d.path,
															),
														}),
											})),
									);
								},
							}
						: undefined,
					// of both computers, stopped ones included: what is bound, whoever started it
					containers:
						o?.definitions && config.features.includes("docker")
							? {
									list: () => deps.host.dockers.containers({ all: true }),
								}
							: undefined,
					// this server's volumes that are a folder (a share, a bind): a mount of one is a use of that folder
					volumes:
						o?.definitions && config.features.includes("docker")
							? folderVolumes(deps.host.docker, () =>
									storage.known().map(({ spec }) => spec),
								)
							: undefined,
				})
			: undefined);
	// last, so that what needs a repair stands above what only needs a look
	attentionSources.push(() => signInEvents(deps.db, deps.clock()));
	const services: AppServices = {
		...deps.services,
		warn: (message) => app.log.warn({}, message),
		access: accessService,
		follow,
		apiTokens,
		memory,
		updates,
		maintenance,
		autoUpdate,
		activity: activityService,
		boxActivity: deps.services?.boxActivity ?? boxActivity,
		processOverview,
		disk: disk.parts,
		driveHealth,
		diskUse: diskUse.service,
		drop,
		media: deps.services?.media ?? mediaWiring?.service,
		netflows: netflowsService,
		connectivity,
		speedtest,
		lan,
		boxes,
		sshServers: sshServers?.service,
		claudeServers,
		vscodeServers,
		hwcheck,
		vscode,
		claudeView,
		claudeEvents,
		claudeBridge,
		claudeApprovals,
		claudeTmux,
		notes: notesOn ? notes : undefined,
		wallpaper,
		desktop,
		serviceGrants,
		assistantAccess,
		passKeys,
		appTargets,
		desktopApps,
		stacks,
		stackSleep,
		catalog,
		git,
		publishing,
		cloudflare,
		dockerServices,
		imageProjects,
		apps,
		appsSettings,
		appsOffload,
		dockerBackups,
		nasStorage,
		stackIcons,
		stackMounts,
		attentionSources,
		guard,
		jobs,
		restart: restartGate,
		machines,
		moves,
		diskMoves,
		firstStarts,
		stackData,
		uploads,
		nas,
		exports: exportsDirs,
		vmMetrics,
		machineLog,
		consoleTickets,
		terminalAccess,
		gateway,
		dns,
		webAddress,
		storage,
		storageWhere,
		backups,
		backupItems,
		icloud,
		takeout,
		notify,
		failure: (what, error) =>
			app.log.error(
				{ name: error instanceof Error ? error.name : "unknown" },
				what,
			),
		backupServers,
		backupScheduler,
		files: deps.files,
		machineFiles,
		archiveTickets,
		neoUpdate,
	};

	// The e2e specs move a browser between networks with a header, on the mock host started for it (never on a real host).
	const forceNetwork = config.mockNetworkHeader
		? (headers: IncomingHttpHeaders) =>
				mockNetworkOf(headers[MOCK_NETWORK_HEADER])
		: undefined;
	// The network of a request that looks a session up outside tRPC (the HTTP routes, the WebSocket upgrades): the same
	// classification `contextFor` makes, so a session counts on the network it was made on everywhere.
	const networkOfRequest: NetworkOfRequest = (req) =>
		forceNetwork?.(req.headers) ??
		accessService.classify(
			policy.clientIp(
				req,
				deps.terminal?.peerAddress?.(req) ?? req.socket.remoteAddress,
			),
			ingressOf(req),
		);
	const makeContext = contextFor(
		deps,
		csrf,
		metrics,
		terminal,
		refusals,
		services,
		consoleRefusals,
		policy,
		accessService,
		forceNetwork,
	);
	// The Assistant: chats, the one run slot, approvals; its chat stream, files and shots are routes below (feature `assistant`).
	const assistantOn =
		config.features.includes("assistant") && !deps.services?.assistant;
	const assistant = assistantOn
		? createAssistant({
				db: deps.db,
				clock: deps.clock,
				secrets,
				auth: deps.auth,
				networkOf: networkOfRequest,
				csrf,
				policy,
				refusal: refusals,
				peerAddress: deps.terminal?.peerAddress,
				log: (message, detail, level) =>
					level === "info"
						? app.log.info(detail, message)
						: app.log.error(detail, message),
				makeContext: (request) =>
					makeContext({ req: request, res: {} } as never),
				enabled: () => config.features.includes("assistant"),
				hostShell: deps.host.shell,
				// Only what is on is handed to the tools. Notes: the store and the live editor (read when a tool runs: it is set after
				// the sync socket is registered below, so the facade reads it from the service object).
				...(notesOn && {
					notes: {
						store: notes.store,
						events: notes.events,
						get live() {
							return notes.live;
						},
					},
				}),
				...(stacks && {
					dockerSecretValues: (name: string) => {
						const row = stacks.store.byName(name);
						return row ? stacks.env.secretValues(row) : [];
					},
				}),
				...(apps && { apps }),
				...(memory?.agentFiles && {
					agentFiles: { files: memory.agentFiles, rights: memory.agentRights },
				}),
				...(machinesOn && { vmDriver: deps.host.vm }),
				...(memory && {
					memoryTools: memory.tools,
					memoryNotes: memory.notes,
					memoryChanges: memory.changes,
					chatRemoved: (chat: string) => void memory.facts.removeFor({ chat }),
					stepStored: () => memory.scrubAgain(),
					...(memory.pages && { memoryPages: memory.pages.assist }),
				}),
				...(config.features.includes("app-login") && { appLogin: true }),
				options: deps.assistant,
			})
		: undefined;
	if (assistant) {
		services.assistant = assistant.service;
		attentionSources.push(() => assistant.service.attention());
		app.addHook("onReady", async () => assistant.start());
		app.addHook("onClose", async () => assistant.stop());
	}
	const cut = {
		boxes,
		machines,
		workers: [stacks, catalog, dockerServices?.images],
		drop: drop.uploads,
		disks: disk.parts.data,
		hwcheck: hwcheckBlocks,
	};
	const assistantAnswers = () =>
		(services.assistant?.activeChat() ?? null) !== null;
	for (const source of cutSources({
		...cut,
		jobs,
		assistant: { answering: assistantAnswers },
	}))
		restartGate.add(source);
	// Settings > Power & services: the restart and the switch-off of this server and of the boxes, and their services.
	const hostOps =
		deps.services?.ops ??
		createHostOps({
			db: deps.db,
			clock: deps.clock,
			host: deps.host,
			name: () => new LookStore(deps.db).local().name ?? hostname(),
			boxes,
			updating: (box) => boxes?.updater?.busy(box) ?? false,
			expect: expectations,
			jobs,
			gate: restartGate,
			// a check of the hardware is asked for per computer
			// a machine that is worked on, too
			work: workSources({
				...cut,
				hwcheck: undefined,
				machines: undefined,
				disks: { busy: diskWork },
			}),
			assistantAnswers,
			aptBusy: () => updates?.apt.busy() ?? false,
			neoUpdating: () => neoUpdate?.underWay() ?? false,
			hwcheck: (box) => hwcheck?.isRunning(box) ?? false,
			machines: machines && {
				list: () => machines.list(),
				power: (name, action) =>
					machines.power(name, action, randomUUID(), { byRestart: true }),
				originals: machines.originals,
				busyWith: (box) => machines.busyWith(box === "local" ? undefined : box),
			},
			docker: config.features.includes("docker"),
			encryption: async () => {
				const preboot = deps.services?.preboot;
				if (!preboot) return null;
				try {
					return await preboot.status();
				} catch (error) {
					// a plain host whose helper is busy says nothing either
					if (preboot.enabled) throw error;
					return null;
				}
			},
			stateLocked: () =>
				!deps.services?.preboot &&
				deps.services?.statelock?.configured === true,
			page: () => gateway?.panelOrigin() ?? null,
			unlockProblem,
			rebootNotes: async () =>
				deps.services?.preboot
					? rebootNotesFromStatus(deps.services.preboot).filter(
							// said in full by the dialog itself
							(note) => note !== REBOOT_NOTE,
						)
					: [],
			kernelHold: () => updates?.apt.kernelHold() ?? null,
			dataDisks: () => dataDisks?.seenNow().length ?? 0,
			hidden: new Set<OpsServiceId>([
				...(gateway ? [] : (["caddy"] as const)),
				...(dns ? [] : (["dns-lan", "dns-ts"] as const)),
				...(cloudflare ? [] : (["cloudflared"] as const)),
				...(config.features.includes("app-login")
					? []
					: (["signin-public"] as const)),
				...(memory ? [] : (["memory"] as const)),
				...(machines ? [] : (["libvirt"] as const)),
				...(config.features.includes("docker")
					? []
					: (["docker", "docker-firewall"] as const)),
			]),
			wanted: wantedHere({
				dns,
				cloudflare,
				dockerHeld: () => dockerStore?.held() ?? null,
			}),
			restartTunnel: cloudflare ? () => cloudflare.restartTunnel() : null,
			notify,
			owners: () =>
				deps.db
					.select({ id: owner.id })
					.from(owner)
					.all()
					.map((row) => row.id),
			networkOf: (ip) => accessService.classify(ip, "main"),
			onError: (what, error) => failed(what)(error),
			// the mock host stays on whatever it is told: nobody waits ten minutes to read that
			...(process.env.NEO_HOST === "mock" && { timing: { goneMs: 10_000 } }),
		});
	services.ops = hostOps;
	attentionSources.push(() => hostOps.attention());
	app.addHook("onReady", async () => hostOps.start());
	app.addHook("onClose", async () => hostOps.stop());

	app.addHook("onSend", async (request, reply) => {
		const names = gateway?.names() ?? null;
		// A route that serves a user-supplied picture sets a much stricter policy of its own (`default-src 'none'; sandbox`).
		const own = (
			request.routeOptions.config as { ownCsp?: boolean } | undefined
		)?.ownCsp;
		if (!own || !reply.hasHeader("content-security-policy"))
			reply.header(
				"content-security-policy",
				contentSecurityPolicy(names ? zoneOf(names) : null),
			);
		reply.header("x-content-type-options", "nosniff");
		// Judged on the matched route, so a percent-encoded `/%74rpc/…` is no-store too.
		if (request.routeOptions.url?.startsWith("/trpc"))
			reply.header("cache-control", "no-store");
	});

	// Session-cookie hardening: a request that came through the gateway over https carries the `__Host-` session cookie or
	// none. The plain-HTTP `neo_session` name is for the interim address, and a sibling app of the zone could toss one
	// into the browser; it is dropped here, before anything reads the cookie (tRPC, uploads, downloads, upgrades).
	app.addHook("onRequest", async (request) => {
		const cookie = request.headers.cookie;
		if (!cookie || config.cookieSecure === "false") return;
		const proto = request.headers["x-forwarded-proto"];
		const peer =
			deps.terminal?.peerAddress?.(request.raw) ?? request.socket.remoteAddress;
		if (
			typeof proto === "string" &&
			peer !== undefined &&
			isLoopback(unmapAddress(peer)) &&
			proto.split(",").every((part) => part.trim().toLowerCase() === "https")
		) {
			const kept = withoutPlainCookies(cookie);
			if (kept === "") delete request.raw.headers.cookie;
			else request.raw.headers.cookie = kept;
		}
	});

	// S8: neo answers only to the names it is reached by (DNS rebinding: a foreign name that resolves to this host).
	// S7: a request that says it came through the tunnel listener is refused on this port. The only exception is a request
	// the tunnel ingress listener handed over after its Access gate passed (`ingressOf`: decided by the accepting socket,
	// never by this header). On an upgrade the socket is closed once the answer is out, as below.
	app.addHook("onRequest", async (request, reply) => {
		const tunnel =
			isTunnelListener(request.headers["x-neo-listener"]) &&
			ingressOf(request.raw) !== "tunnel";
		const foreign = !policy.hostAllowed(request.headers.host);
		if (!tunnel && !foreign) return;
		if (request.headers.upgrade?.toLowerCase() === "websocket")
			reply.raw.once("finish", () => request.raw.socket.destroySoon());
		return tunnel
			? reply.code(403).send({ error: "Forbidden" })
			: reply.code(421).send({ error: "Misdirected request" });
	});

	// SameSite=Lax does not stop a page on another port of the same host. So every change (any non-GET call,
	// so every tRPC mutation) and every WebSocket upgrade must come from an allow-listed origin. A missing Origin fails too.
	app.addHook("onRequest", async (request, reply) => {
		const upgrade = request.headers.upgrade?.toLowerCase() === "websocket";
		if (SAFE_METHODS.has(request.method) && !upgrade) return;
		// `/mcp` is signed in with a bearer token, never a cookie, so there is nothing for a page on another origin to ride on; the route
		// refuses a browser's foreign Origin itself and lets a client without one (Claude Code) through.
		if (!upgrade && request.url.split("?")[0] === MCP_PATH) return;
		// The same holds for the inbox of the iPhone Shortcut (an upload-only token): bearer only, and the route refuses a foreign Origin.
		if (!upgrade && request.url.split("?")[0] === DROP_INBOX_PATH) return;
		// And for Memory's computers: a token each, no cookie.
		if (!upgrade && isMemoryDevicePath(request.url)) return;
		// The ready message of a new box comes from curl on that host, which has no Origin; the route refuses a browser itself.
		if (!upgrade && isBoxSetupPostPath(request.url)) return;
		if (!isAllowedOrigin(policy.allowedOrigins(), request.headers.origin)) {
			// Node does not track the socket of an upgrade request, so close it ourselves once the 403 is out,
			// or app.close() waits for it forever.
			if (upgrade) {
				if (request.url.startsWith("/ws/terminal/")) {
					refusals("origin", policy.clientIp(request));
				}
				if (request.url.startsWith("/ws/console/")) {
					consoleRefusals("origin", policy.clientIp(request));
				}
				if (request.url.startsWith("/ws/notes/")) {
					notesRefusals("origin", policy.clientIp(request));
				}
				reply.raw.once("finish", () => request.raw.socket.destroySoon());
			}
			return reply.code(403).send({ error: "Forbidden" });
		}
	});

	// While neod is about to restart nothing that changes starts outside tRPC either (uploads, MCP); tRPC calls are judged by
	// their own middleware. An upload only lives while its request does, so it is counted for what asks whether a restart
	// would cut something off.
	app.addHook("onRequest", async (request, reply) => {
		if (SAFE_METHODS.has(request.method)) return;
		const path = request.url.split("?")[0] ?? "";
		if (path.startsWith("/trpc/")) return;
		if (restartGate.holding())
			return reply.code(503).send({ error: restartGate.reason() });
		if (path !== FILES.UPLOAD_PATH) return;
		const done = restartGate.track(
			"A file is being uploaded. Wait until that is done.",
		);
		reply.raw.once("close", done);
	});

	// The network access policy for everything that is not a tRPC call: the HTTP routes under /api, /download and /upload and the
	// WebSocket upgrades. Each maps to an app (`access/map.ts`; a route that is not mapped is refused), and the app's level on the
	// network the request comes from decides. tRPC procedures and `/mcp` are judged by the procedure
	// middleware instead (they map to an app per call). A refusal is a 403 before the route or the upgrade does anything.
	/** What `checkAccess` reads of a request that is not a tRPC call: its network (from the real peer and the socket it came in on) and its session. */
	const accessCtxOf = (
		request: FastifyRequest,
		session: Session | null,
	): AccessCtx => ({
		network: networkOfRequest(request.raw),
		session,
		deps: { db: deps.db },
		services: { access: accessService },
	});
	/** What judged a request's level here, for whatever goes on after the hook. */
	const judged = new WeakMap<IncomingMessage, () => void>();
	/** A socket is held by its handler; without a judge for its request it does not stay. */
	const followSocket = (
		request: IncomingMessage,
		end: (refusal: NeoError) => void,
	) =>
		follow.hold(
			judged.get(request) ??
				(() => {
					throw new NeoError("FORBIDDEN", "Not available.");
				}),
			end,
		);
	app.addHook("onRequest", async (request, reply) => {
		// No route answers this (the not-found handler does): there is nothing to protect, and it stays a 404.
		if (request.is404) return;
		const upgrade = request.headers.upgrade?.toLowerCase() === "websocket";
		const peer =
			deps.terminal?.peerAddress?.(request.raw) ?? request.socket.remoteAddress;
		const ip = policy.clientIp(request, peer);
		let session: Session | null = null;
		const refuse = (message: string, reason: string) => {
			try {
				accessService.refused(reason, ip, session?.ownerId);
			} catch (error) {
				app.log.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"access audit failed",
				);
			}
			// Node does not track the socket of an upgrade request: close it once the 403 is out.
			if (upgrade)
				reply.raw.once("finish", () => request.raw.socket.destroySoon());
			return reply.code(403).send({ error: message });
		};
		// The route the router matched (`/ws/terminal/:sessionId`), never the raw URL: the router percent-decodes the path before it
		// matches, so `/%77s/terminal/<id>` reaches the same route as `/ws/terminal/<id>`, and only the matched route says what it is.
		const routeUrl = request.routeOptions.url;
		if (routeUrl === undefined)
			return refuse("This is not available.", "unmapped");
		let mapped: ReturnType<typeof appOfRoute>;
		try {
			mapped = appOfRoute(request.method, routeUrl);
		} catch {
			return refuse("This is not available.", "unmapped");
		}
		if (mapped === "open" || mapped === "outside") return;
		const cookie = request.headers.cookie;
		session = cookie
			? deps.auth.validate(cookie, networkOfRequest(request.raw))
			: null;
		// The terminal's routes name a session: the host's terminal and a machine's are different apps.
		let target: AppId = mapped;
		if (isTerminalSessionRoute(routeUrl)) {
			const sessionId = (request.params as { sessionId?: unknown } | undefined)
				?.sessionId;
			const of =
				typeof sessionId === "string"
					? terminal.get(sessionId)?.target
					: undefined;
			// a machine's shell is `shells`; a container's is `hostTerminal`, except an app's proven dev container (`shells`)
			target = await terminalAppOf(
				deps.host.docker,
				of,
				devProofOf(apps),
				() => deps.host.dockers.boxes().length > 0,
			);
		}
		const kind = kindOfRoute(request.method, routeUrl);
		const at = networkOfRequest(request.raw);
		try {
			checkAccess(accessCtxOf(request, session), target, kind);
		} catch (error) {
			if (error instanceof NeoError)
				return refuse(error.message, `${target} ${kind}`);
			throw error;
		}
		// without a session the route's own gate refuses
		if (session === null) return;
		const live = session;
		const judge = () => {
			if (!deps.auth.isActive(live.id))
				throw new NeoError("UNAUTHENTICATED", "Sign in first");
			const network = networkOfRequest(request.raw);
			if (network !== at)
				throw new NeoError("UNAUTHENTICATED", OTHER_NETWORK(network));
			try {
				checkAccess(accessCtxOf(request, live), target, kind);
			} catch (error) {
				if (follow.first(`${live.id} ${target}`))
					accessService.refused(`${target} ${kind}`, ip, live.ownerId);
				throw error;
			}
		};
		judged.set(request.raw, judge);
		// An answer can take long (a download): it is held until it is out. A change that is being made is not cut.
		if (!upgrade && (request.method === "GET" || request.method === "HEAD"))
			finished(
				reply.raw,
				follow.hold(judge, () => request.raw.socket.destroy()),
			);
	});

	// tRPC packs several calls into one request (`/trpc/a,b,c?batch=1`). Login guesses must not ride that way: one call per request.
	app.addHook("onRequest", async (request, reply) => {
		// The route the router matched, not the raw URL: `/%74rpc/…` reaches the same route as `/trpc/…`, and Fastify has
		// already decoded the `:path` parameter.
		if (request.routeOptions.url !== "/trpc/:path") return;
		const calls = String(
			(request.params as { path?: unknown }).path ?? "",
		).split(",");
		if (calls.filter((call) => call === "auth.login").length > 1) {
			return reply.code(400).send({ error: "One login per request" });
		}
	});

	// A status below 500 keeps its own answer; anything else gets one fixed sentence and the cause goes to the log.
	// The error is never handed back to Fastify: its own handler would send the message and log the stack.
	app.setErrorHandler((error: FastifyError, request, reply) => {
		const own = error.statusCode;
		const status =
			typeof own === "number" && own >= 400 && own <= 599 ? own : 500;
		// A change of a database that is over the body limit never reaches tRPC: it is answered as tRPC would, so that the
		// page can say what happened and keeps what was typed.
		if (
			status === 413 &&
			request.url.startsWith("/trpc/") &&
			request.url.split("?", 1)[0]?.includes("notes.db.")
		)
			return reply.code(413).send({
				error: {
					message:
						"This change is too large to send at once, so nothing was changed. Make it in smaller steps.",
					code: -32013,
					data: { code: "PAYLOAD_TOO_LARGE", httpStatus: 413 },
				},
			});
		if (status < 500) {
			return reply.code(status).send({
				statusCode: status,
				code: error.code,
				error: error.name,
				message: error.message,
			});
		}
		request.log.error({ name: error.name, code: error.code }, "request failed");
		return reply.code(500).send({ error: "Internal error" });
	});

	// which neod answers: a page that waits for a restart sees by it that a new one is there
	const instance = randomUUID();
	app.get("/healthz", async () => ({
		...healthStatus(config.version),
		instance,
	}));

	await app.register(fastifyWebsocket, {
		options: {
			maxPayload: MAX_FRAME,
			// noVNC offers the subprotocol `binary` and wants it echoed; a browser that offers nothing else gets none.
			handleProtocols: (protocols: Set<string>) =>
				protocols.has("binary") ? "binary" : false,
		},
	});
	await app.register(fastifyTRPCPlugin, {
		prefix: "/trpc",
		useWSS: true,
		trpcOptions: {
			router: appRouter,
			createContext: makeContext,
			// Ping so a phone that went to sleep is noticed; the client reconnects and resyncs.
			keepAlive: { enabled: true, pingMs: 30_000, pongWaitMs: 5_000 },
			// On a WebSocket there is no Fastify request, so this logs on the app.
			onError({ error, path }: { error: TRPCError; path: string | undefined }) {
				// The cause is logged by name and code only: a database error's text carries table names and values.
				app.log.error(
					{ path, code: error.code, cause: error.cause?.name },
					"procedure failed",
				);
			},
		},
	});

	registerIsoUpload(app, {
		store: () => services.uploads,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
	});
	registerNeoUpdateUpload(app, {
		store: () => services.neoUpdate?.uploadStore,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
	});

	registerWallpaperRoutes(app, {
		store: () => wallpaper,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		db: deps.db,
		clock: deps.clock,
		policy,
		enabled: () => config.features.includes("desktop"),
		current: () => customWallpaperOf(readDesktopPrefs(deps.db)),
	});

	registerCatalogIconRoute(app, {
		auth: deps.auth,
		networkOf: networkOfRequest,
		catalog: () => services.catalog,
	});

	registerStackIconRoute(app, {
		auth: deps.auth,
		networkOf: networkOfRequest,
		icons: () => services.stackIcons,
		stackExists: (id) => !!services.stacks?.store.byId(id),
	});

	registerReadmeImageRoute(app, {
		auth: deps.auth,
		networkOf: networkOfRequest,
		readme: () => services.catalog?.readmeService,
	});

	registerIconRoute(app, {
		auth: deps.auth,
		networkOf: networkOfRequest,
		icons: () =>
			config.features.includes("desktop") &&
			config.features.includes("desktop.services")
				? services.desktop?.icons
				: undefined,
	});

	registerExportDownload(app, {
		dir: () => services.exports?.dir,
		auth: deps.auth,
		networkOf: networkOfRequest,
		enabled: () => config.features.includes("machines.export"),
	});

	registerLogsDownload(app, {
		docker: () =>
			dockerOn ? (dockerServices?.logDocker ?? deps.host.docker) : undefined,
		auth: deps.auth,
		networkOf: networkOfRequest,
		origins: config.origins,
		clock: deps.clock,
	});

	registerFilesRoutes(
		app,
		{
			db: deps.db,
			clock: deps.clock,
			auth: deps.auth,
			networkOf: networkOfRequest,
			csrf,
			policy,
			refusal: refusals,
			peerAddress: deps.terminal?.peerAddress,
			service: () => deps.files,
			machines: machineFiles,
			archiveTickets,
			refusedAccess: (reason, ip, actor) =>
				accessService.refused(reason, ip, actor),
			enabled: () => terminalOn,
		},
		deps.files?.maxUploadBytes ?? FILES.DEFAULT_MAX_UPLOAD_BYTES,
	);

	registerDropRoutes(app, {
		db: deps.db,
		clock: deps.clock,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		policy,
		peerAddress: deps.terminal?.peerAddress,
		uploads: drop.uploads,
		storage: drop.storage,
		items: drop.items,
		devices: drop.devices,
		rooms: drop.rooms,
	});

	registerDropInbox(app, {
		db: deps.db,
		clock: deps.clock,
		tokens: apiTokens,
		// Its own counter: bad bearers here and bad bearers at /mcp do not lock each other out.
		limiter: new RateLimiter(),
		policy,
		peerAddress: deps.terminal?.peerAddress,
		uploads: drop.uploads,
		items: drop.items,
		originAllowed: (origin) => isAllowedOrigin(policy.allowedOrigins(), origin),
	});

	// Memory's computers send here (`/api/memory/device/*`), on this app only, never on the tunnel ingress app.
	if (memory)
		registerMemory(app, memory, {
			originAllowed: (origin) =>
				isAllowedOrigin(policy.allowedOrigins(), origin),
			peerAddress: deps.terminal?.peerAddress,
			clientIp: (request, peer) => policy.clientIp(request, peer),
			// the private name only, as in the command of "Add a computer"
			origin: () => {
				const names = gateway?.names();
				return names ? panelOrigin(names) : undefined;
			},
		});

	// Memory's export, downloaded by the signed-in browser with a one-time ticket.
	if (memory)
		registerMemoryExport(app, {
			db: deps.db,
			clock: deps.clock,
			auth: deps.auth,
			networkOf: networkOfRequest,
			csrf,
			policy,
			refusal: refusals,
			peerAddress: deps.terminal?.peerAddress,
			exporter: memory.export,
		});

	// The ZIP of a web chat export, sent by the signed-in owner.
	if (memory)
		registerMemoryImport(app, {
			db: deps.db,
			clock: deps.clock,
			auth: deps.auth,
			networkOf: networkOfRequest,
			csrf,
			policy,
			refusal: refusals,
			peerAddress: deps.terminal?.peerAddress,
			imports: memory.imports,
		});

	// The setup script of a new box, its release and its ready message (served only while an adoption is open).
	if (boxes)
		registerBoxSetupRoutes(app, {
			service: boxes,
			clock: deps.clock,
			policy,
			peerAddress: deps.terminal?.peerAddress,
		});

	registerBackupDownloadRoute(app, {
		db: deps.db,
		clock: deps.clock,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		policy,
		refusal: refusals,
		peerAddress: deps.terminal?.peerAddress,
		browse: () => backupItems?.browse,
	});

	registerTakeoutCsvRoute(app, {
		db: deps.db,
		clock: deps.clock,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		policy,
		refusal: refusals,
		peerAddress: deps.terminal?.peerAddress,
		takeout: () => takeout,
	});

	registerVolumeFileRoute(app, {
		db: deps.db,
		clock: deps.clock,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		policy,
		refusal: refusals,
		peerAddress: deps.terminal?.peerAddress,
		docker: () => dockerServices,
		refusedAccess: (reason, ip, actor) =>
			accessService.refused(reason, ip, actor),
	});

	registerTerminalPaste(app, {
		db: deps.db,
		clock: deps.clock,
		auth: deps.auth,
		networkOf: networkOfRequest,
		csrf,
		policy,
		refusal: refusals,
		peerAddress: deps.terminal?.peerAddress,
		enabled: () => terminalOn,
		service: () => pasteService,
	});

	registerTerminalWs(app, {
		db: deps.db,
		auth: deps.auth,
		follow: followSocket,
		networkOf: networkOfRequest,
		registry: terminal,
		driver: deps.host.terminal,
		clock: deps.clock,
		enabled: terminalOn,
		audit: refusals,
		policy,
		peerAddress: deps.terminal?.peerAddress,
		revalidateMs: deps.terminal?.revalidateMs,
		silentAskMs: deps.terminal?.silentAskMs,
		// typing into a session of a saved server: its Claude Code is tried now, if it was cut off
		typed: (target) => claudeServers?.wake(target, "press"),
	});

	if (notesOn && notesFiles) {
		registerNotesFiles(app, {
			db: deps.db,
			clock: deps.clock,
			auth: deps.auth,
			networkOf: networkOfRequest,
			csrf,
			policy,
			refusal: notesRefusals,
			peerAddress: deps.terminal?.peerAddress,
			enabled: () => notesOn,
			tree: noteTree,
			attachments: notesFiles.attachments,
		});
	}

	const notesLive = registerNotesSync(app, {
		follow: followSocket,
		auth: deps.auth,
		networkOf: networkOfRequest,
		store: notes.store,
		events: notes.events,
		versions: notes.versions,
		policy,
		audit: notesRefusals,
		enabled: notesOn,
		peerAddress: deps.terminal?.peerAddress,
		limits: deps.notes?.limits,
		revalidateMs: deps.notes?.revalidateMs,
		pingMs: deps.notes?.pingMs,
		// The upgrade only needs `view` (the access hook above); every update the socket sends needs `change` on Notes.
		mayEdit: (request, session) => {
			try {
				checkAccess(accessCtxOf(request, session), "notes", "change");
				return true;
			} catch {
				return false;
			}
		},
	});
	// The Assistant's notes tools edit open pages through this (`services.notes.live`). The app also carries it as a field, so
	// whoever created the app can reach it without the service object they handed in being changed.
	if (notesOn) notes.live = notesLive;
	app.decorate("notesLive", notesOn ? notesLive : undefined);

	if (consoleTickets) {
		registerConsoleWs(app, {
			db: deps.db,
			auth: deps.auth,
			follow: followSocket,
			networkOf: networkOfRequest,
			tickets: consoleTickets,
			machines,
			driver: deps.host.vm,
			clock: deps.clock,
			audit: consoleRefusals,
			policy,
			enabled: machinesOn,
			peerAddress: deps.terminal?.peerAddress,
			revalidateMs: deps.console?.revalidateMs,
			pingMs: deps.console?.pingMs,
			pongTimeoutMs: deps.console?.pongTimeoutMs,
		});
		registerConsoleScreenshot(app, {
			auth: deps.auth,
			networkOf: networkOfRequest,
			machines: () => machines,
			driver: deps.host.vm,
			minIntervalMs: deps.console?.screenshotMinIntervalMs,
		});
	}

	assistant?.registerRoutes(app, followSocket);
	// `/mcp` (API tokens, spec 4.5): on this app only, never on the tunnel ingress app. It needs the Assistant's tools, so it is there with the feature.
	if (assistant) {
		registerMcpRoute(app, {
			tokens: apiTokens,
			// Its own counter: bad bearers and bad passwords do not lock each other out.
			limiter: new RateLimiter(),
			makeContext: (request) => makeContext({ req: request, res: {} } as never),
			registry: assistant.registry,
			assistant: assistant.service,
			originAllowed: (origin) =>
				isAllowedOrigin(policy.allowedOrigins(), origin),
			log: (message, detail, level) =>
				level === "info"
					? app.log.info(detail, message)
					: app.log.error(detail, message),
			clock: deps.clock,
			version: config.version,
		});
	}

	const { webDist } = config;
	if (webDist) await app.register(fastifyStatic, { root: webDist });
	app.setNotFoundHandler((request, reply) => {
		if (
			!webDist ||
			request.method !== "GET" ||
			request.url.startsWith("/trpc")
		) {
			return reply.code(404).send({ error: "Not found" });
		}
		return reply.sendFile("index.html");
	});

	return app;
}
