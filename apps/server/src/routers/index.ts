import { assistantRouter } from "../assistant/router.js";
import { router } from "../trpc.js";
import { accessRouter } from "./access.js";
import { activityRouter } from "./activity.js";
import { apiTokensRouter } from "./api-tokens.js";
import { appLoginRouter } from "./app-login.js";
import { approvalsRouter } from "./approvals.js";
import { appsRouter } from "./apps.js";
import { attentionRouter } from "./attention.js";
import { authRouter } from "./auth.js";
import { autoUpdateRouter } from "./auto-update.js";
import { backupsRouter } from "./backups.js";
import { boxesRouter } from "./boxes.js";
import { catalogRouter } from "./catalog.js";
import { claudeBridgeRouter } from "./claude-bridge.js";
import { cloudflareRouter } from "./cloudflare.js";
import { connectivityRouter } from "./connectivity.js";
import { desktopRouter } from "./desktop.js";
import { devicesRouter } from "./devices.js";
import { diskRouter } from "./disk.js";
import { dockerRouter } from "./docker.js";
import { dropRouter } from "./drop.js";
import { encryptionRouter } from "./encryption.js";
import { featuresRouter } from "./features.js";
import { filesRouter } from "./files.js";
import { guestsRouter } from "./guests.js";
import { healthRouter } from "./health.js";
import { homeRouter } from "./home.js";
import { hostRouter } from "./host.js";
import { hwcheckRouter } from "./hwcheck.js";
import { imageProjectsRouter } from "./image-projects.js";
import { isoRouter } from "./iso.js";
import { jobsRouter } from "./jobs.js";
import { knownHostsRouter } from "./knownHosts.js";
import { lanRouter } from "./lan.js";
import { lookRouter } from "./look.js";
import { machinesRouter } from "./machines.js";
import { maintenanceRouter } from "./maintenance.js";
import { mediaRouter } from "./media.js";
import { memoryRouter } from "./memory.js";
import { metricsRouter } from "./metrics.js";
import { neoUpdateRouter } from "./neo-update.js";
import { netflowsRouter } from "./netflows.js";
import { networkRouter } from "./network.js";
import { notesRouter } from "./notes.js";
import { notificationsRouter } from "./notifications.js";
import { opsRouter } from "./ops/index.js";
import { passkeysRouter } from "./passkeys.js";
import { processesRouter } from "./processes.js";
import { settingsRouter } from "./settings.js";
import { signInProviderRouter } from "./sign-in-provider.js";
import { speedtestRouter } from "./speedtest.js";
import { sshKeysRouter } from "./sshKeys.js";
import { sshServersRouter } from "./sshServers.js";
import { stacksRouter } from "./stacks.js";
import { statelockRouter } from "./statelock.js";
import { storageRouter } from "./storage.js";
import { terminalRouter } from "./terminal.js";
import { totpRouter } from "./totp.js";
import { updatesRouter } from "./updates.js";
import { vscodeRouter } from "./vscode.js";

export const appRouter = router({
	access: accessRouter,
	activity: activityRouter,
	apiTokens: apiTokensRouter,
	appLogin: appLoginRouter,
	approvals: approvalsRouter,
	apps: appsRouter,
	assistant: assistantRouter,
	attention: attentionRouter,
	auth: authRouter,
	autoUpdate: autoUpdateRouter,
	// `backups.docker` (4.4) is mounted inside the backups router, next to the VM backups of 2c.
	backups: backupsRouter,
	boxes: boxesRouter,
	catalog: catalogRouter,
	cloudflare: cloudflareRouter,
	connectivity: connectivityRouter,
	desktop: desktopRouter,
	devices: devicesRouter,
	disk: diskRouter,
	drop: dropRouter,
	docker: dockerRouter,
	features: featuresRouter,
	files: filesRouter,
	guests: guestsRouter,
	signInProvider: signInProviderRouter,
	health: healthRouter,
	home: homeRouter,
	hwcheck: hwcheckRouter,
	host: hostRouter,
	imageProjects: imageProjectsRouter,
	iso: isoRouter,
	jobs: jobsRouter,
	knownHosts: knownHostsRouter,
	lan: lanRouter,
	look: lookRouter,
	machines: machinesRouter,
	maintenance: maintenanceRouter,
	media: mediaRouter,
	memory: memoryRouter,
	metrics: metricsRouter,
	neoUpdate: neoUpdateRouter,
	netflows: netflowsRouter,
	network: networkRouter,
	notes: notesRouter,
	notifications: notificationsRouter,
	passkeys: passkeysRouter,
	processes: processesRouter,
	claudeBridge: claudeBridgeRouter,
	settings: settingsRouter,
	speedtest: speedtestRouter,
	sshKeys: sshKeysRouter,
	sshServers: sshServersRouter,
	stacks: stacksRouter,
	statelock: statelockRouter,
	encryption: encryptionRouter,
	storage: storageRouter,
	terminal: terminalRouter,
	totp: totpRouter,
	ops: opsRouter,
	updates: updatesRouter,
	vscode: vscodeRouter,
});

export type AppRouter = typeof appRouter;
