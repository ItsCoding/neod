import { createBoxedDocker } from "./box/boxed-docker.js";
import { createCompositeVm } from "./box/composite-vm.js";
import {
	dockerShellSpawner,
	localShellSpawner,
	withContainerShells,
} from "./container-shell.js";
import { createRealHelper } from "./helper-client.js";
import { createMockActivity } from "./mock/activity.js";
import {
	createMockAddresses,
	createMockCaddy,
	createMockUnits,
} from "./mock/caddy.js";
import { createMockDocker, type MockDockerOptions } from "./mock/docker.js";
import { createMockHardware } from "./mock/hardware.js";
import { createMockHelper, type MockHelperOptions } from "./mock/helper.js";
import { createMockLan, type MockLanOptions } from "./mock/lan.js";
import { createMockMetrics } from "./mock/metrics.js";
import { createMockNetflows, type MockFlowOptions } from "./mock/netflows.js";
import { createMockServices } from "./mock/ops-facts.js";
import { createProcessScenario } from "./mock/process-scenario.js";
import { mockQemuImg } from "./mock/qemu-img.js";
import { createMockRemote } from "./mock/remote-server.js";
import { createMockSshServers } from "./mock/ssh-servers.js";
import {
	createMockAdvertisedRoutes,
	createMockTailscale,
} from "./mock/tailscale.js";
import { createMockTerminal } from "./mock/terminal.js";
import { createMockHostSettings, createMockTime } from "./mock/time.js";
import { createMockVm, type MockVmOptions } from "./mock/vm.js";
import type {
	HostDrivers,
	HostExec,
	HostSshIdentity,
	RealCaddyOptions,
	RealDockerOptions,
	RealHelperOptions,
	RealUnitsOptions,
	RealVmOptions,
	TerminalDriver,
} from "./ports.js";
import { createRealActivity } from "./real/activity.js";
import { createRealAddresses } from "./real/addresses.js";
import { createRealCaddy } from "./real/caddy.js";
import { createRealDocker } from "./real/docker.js";
import { createHardwareDriver } from "./real/hardware.js";
import { createRealHostShell } from "./real/host-exec.js";
import { createRealLan } from "./real/lan.js";
import { createRealVm } from "./real/libvirt.js";
import { createRealMetrics } from "./real/metrics.js";
import { readOpsFacts } from "./real/ops-facts.js";
import { createRealTailscale } from "./real/tailscale.js";
import { createRealTerminal } from "./real/terminal.js";
import { createRealTime } from "./real/time.js";
import { createRealUnits } from "./real/units.js";
import { createRealRemote } from "./remote/real.js";
import { createRealSshServers } from "./remote/server-ssh-driver.js";

export { SPLIT_AUTHORIZED_KEYS } from "./authorized-keys.js";
export * from "./box/index.js";
export {
	CLAUDE_READ_MAX_BYTES,
	CLAUDE_READ_SCRIPT,
	CLAUDE_SUBAGENT_PATH,
	CLAUDE_TOOL_RESULT_PATH,
	CLAUDE_TRANSCRIPT_PATH,
	type ClaudeReadOptions,
	type ClaudeReadResult,
	isClaudeReadPath,
} from "./claude-read.js";
export type { ContainerShellOptions } from "./container-shell.js";
export {
	CONTAINER_SHELL_SCRIPT,
	containerShellArgs,
	dockerShellSpawner,
	localShellSpawner,
	targetIdOf,
	withContainerShells,
} from "./container-shell.js";
export { composeArgv, withProjectEnv } from "./docker/compose.js";
export { dockerEnv } from "./docker/env.js";
export {
	isWallError,
	WallError,
	wallDeniedError,
	wallSetupError,
} from "./docker/errors.js";
export { parseInspectContainers, parseVolumes } from "./docker/parse.js";
export { runOnceArgv } from "./docker/run-args.js";
export {
	MEDIA_LABEL,
	MEDIA_LABEL_FILTER,
	runOnceHostFlags,
} from "./docker/run-once-options.js";
export {
	parseVolumeHeader,
	parseVolumeListing,
	VOLUME_BROWSER_LABEL,
	VOLUME_MOUNT,
	VOLUME_PROTOCOL,
	VOLUME_READ_SCRIPT,
	type VolumeHeader,
	type VolumeListed,
	type VolumeListing,
	type VolumeReadSpec,
	volumePathProblem,
	volumeReadArgs,
} from "./docker/volume-read.js";
export {
	BUILD_ANSWER_MS,
	type ComposeWall,
	counted,
	limitedPaths,
	nodeWallPaths,
	PATH_ANSWER_MS,
	pendingLooks,
	projectGrant,
	runsUnlimited,
	upGrant,
	type WallDenial,
	type WallGrant,
	type WallMode,
	type WallOffReason,
	type WallPaths,
	type WallState,
	wallDenies,
	wallJudge,
	wallMode,
	wallPlaces,
} from "./docker/wall.js";
export { execFileResult, spawnStream } from "./exec.js";
export { createRealHelper } from "./helper-client.js";
export {
	type KeyPermission,
	keyAllowsForwarding,
	keyPermissions,
	TERMINAL_KEY_OPTIONS,
} from "./key-options.js";
export type { LanDriver, LanInterface } from "./lan.js";
export { backupVolumeName, isScratchVolume } from "./libvirt/backup.js";
export {
	BACKUP_RUN_ID,
	MergeRefused,
	onBackupLayer,
} from "./libvirt/backup-layer.js";
export { OwnerStep } from "./libvirt/backup-snapshot.js";
export { freedMemoryReason, withFreedMemory } from "./libvirt/freed-memory.js";
export {
	assertReadable,
	firmwareHoldersOf,
	HOLDINGS_CONCURRENCY,
	type Holdings,
	holdersIn,
	holdingsOf,
	type MachineFiles,
	machineFiles,
	UNREADABLE_TEXT,
} from "./libvirt/holdings.js";
export {
	assertDefinitionDisksSelfContained,
	assertVolumeSelfContained,
	type ChainLink,
	chainOf,
	type DiskFormat,
	type DiskUse,
	type GuardOptions,
	hardDiskVolumes,
	headOf,
	readQcow2Head,
} from "./libvirt/image-guard.js";
export { overlayIdOf, overlayName } from "./libvirt/overlay-name.js";
export {
	type ParsedDomain,
	POOL_DIRS,
	parseDomainXml,
} from "./libvirt/parse.js";
export { qcow2Header } from "./libvirt/qcow2-fixture.js";
export {
	auditAgentDomain,
	auditRestoredDomain,
	type RestoreExpectation,
	rawXmlProblem,
} from "./libvirt/xml/audit.js";
export { buildDomainXml } from "./libvirt/xml/build.js";
export { editDomain } from "./libvirt/xml/edit.js";
export { FIRMWARE, NVRAM_DIR } from "./libvirt/xml/firmware.js";
export {
	type FirmwareElsewhere,
	firmwareElsewhere,
} from "./libvirt/xml/firmware-place.js";
export { createMockActivity } from "./mock/activity.js";
export {
	MOCK_APT_CHECK_LOG,
	type MockApt,
	type MockAptOptions,
} from "./mock/apt.js";
export {
	createMockAddresses,
	createMockCaddy,
	createMockUnits,
	MOCK_CADDY_BOOTSTRAP,
	type MockCaddy,
	type MockCaddyOptions,
	type MockUnits,
} from "./mock/caddy.js";
export {
	type MockDriveHistory,
	type MockDriveScenario,
	mockDriveHistory,
	mockDriveReading,
	mockDriveScenario,
} from "./mock/disk-use.js";
export {
	createMockDocker,
	type MockDocker,
	type MockDockerOptions,
} from "./mock/docker.js";
export { mockRemoteDigest } from "./mock/docker-seed.js";
export {
	type MockSystemMoveMode,
	mockDrives,
	mockSystemMoveMode,
} from "./mock/drives.js";
export { createMockHardware } from "./mock/hardware.js";
export {
	createMockHelper,
	createMockHelperHandle,
	type MockFirmware,
	type MockHelper,
	type MockHelperOptions,
	type MockMount,
} from "./mock/helper.js";
export { createMockHwcheck, type MockHwcheckOptions } from "./mock/hwcheck.js";
export {
	createMockLan,
	MOCK_LAN,
	type MockLan,
	type MockLanOptions,
	type MockSentDatagram,
	magicTarget,
} from "./mock/lan.js";
export { createMockMetrics } from "./mock/metrics.js";
export {
	createMockFlowSource,
	createMockNetflows,
	E2E_FLOWS,
	type MockFlow,
	type MockFlowOptions,
} from "./mock/netflows.js";
export * from "./mock/netflows-packets.js";
export {
	createMockOpsFacts,
	createMockServices,
	type MockOpsEvent,
	type MockOpsFactsOptions,
} from "./mock/ops-facts.js";
export {
	createMockPreboot,
	MOCK_ENCRYPTION_MODES,
	type MockEncryptionMode,
	type MockPreboot,
	mockEncryptionMode,
} from "./mock/preboot.js";
export {
	createMockRemote,
	type MockRemote,
	type MockRemoteOptions,
} from "./mock/remote-server.js";
export {
	createMockSshServers,
	MOCK_JUMP_PASSWORD,
	MOCK_SERVER_PASSWORD,
	type MockSshServers,
} from "./mock/ssh-servers.js";
export {
	createMockAdvertisedRoutes,
	createMockTailscale,
	type MockAdvertisedRoutes,
} from "./mock/tailscale.js";
export { createMockTerminal } from "./mock/terminal.js";
export {
	createMockHostSettings,
	createMockTime,
	type MockHostSettings,
	type MockHostSettingsOptions,
} from "./mock/time.js";
export { createMockVm, type MockVm, type MockVmOptions } from "./mock/vm.js";
export {
	createMockVmApt,
	linkGuest,
	type MockVmApt,
	type MockVmAptOptions,
} from "./mock/vm-apt.js";
export type {
	ActivityDriver,
	AttachOptions,
	BackupSnapshot,
	BoxLayerKeeper,
	CaddyAdmin,
	ComposeBuilds,
	ComposeModel,
	ComposeProject,
	ComposeRunner,
	ContainerMount,
	ContainerRecord,
	ContainerSecurity,
	ContainerStats,
	DiskFacts,
	DockerDriver,
	DockerEvent,
	DockerFollow,
	DockerInfo,
	DomainSpec,
	DomainStats,
	ExecResult,
	ExecSpec,
	ExecStreamSpec,
	FlowSource,
	FlowStreamKind,
	HardwareDriver,
	HelperCallOptions,
	HelperClient,
	HostAddresses,
	HostDrivers,
	HostExec,
	HostFacts,
	HostShell,
	HostShellResult,
	HostShellRun,
	HostSshIdentity,
	HostTime,
	HostTimeStatus,
	ImageRecord,
	JobRunner,
	JobSnapshot,
	JobSpec,
	KeptDefinition,
	MetricsDriver,
	NetflowsDriver,
	NetworkRecord,
	NetworkSpec,
	NfsTables,
	PasteStored,
	PasteStoreOptions,
	PoolInfo,
	PtyAttachment,
	RawGpu,
	RawHardware,
	RawHardwareFacts,
	RawSourceStatus,
	RawSystemFacts,
	RawThread,
	RealCaddyOptions,
	RealDockerOptions,
	RealHelperOptions,
	RealTailscaleOptions,
	RealUnitsOptions,
	RealVmOptions,
	RegistryAuth,
	RemoteExit,
	RemoteProcess,
	RemoteSession,
	ResolvedServer,
	ResolvedTerminalTarget,
	ReverseTunnelOptions,
	RunOnceSpec,
	RunOnceStreamSpec,
	RunScriptOptions,
	RunScriptResult,
	ScopeCounters,
	ScopeSnapshot,
	ServerHold,
	ServerReportHandler,
	ServerScriptOptions,
	SessionPresence,
	ShellPty,
	SpawnRemoteOptions,
	SpawnStream,
	SshServerDriver,
	SshServerKeyInstall,
	TailscaleDriver,
	TcpSocket,
	TcpSockets,
	TerminalDriver,
	TerminalSpec,
	TerminalTargetResolver,
	Tunnel,
	TunnelOptions,
	UnitControl,
	VmCapabilities,
	VmDriver,
	VmEvent,
	VmKeptDefinitions,
	VmLayerFacts,
	VolumeClaim,
	VolumeInfo,
	VolumeRecord,
	VolumeSpec,
} from "./ports.js";
export { chunkOf, writePty } from "./pty.js";
export { type PasswordRun, runWithPassword } from "./pty-password.js";
export {
	type SpawnTextPty,
	spawnTextPty,
	type TextPty,
} from "./pty-text.js";
export { remoteCommand, shellQuote } from "./quote.js";
export { createRealActivity } from "./real/activity.js";
export { createRealAddresses, networkOf } from "./real/addresses.js";
export { createRealCaddy } from "./real/caddy.js";
export { readDiskCounters } from "./real/disk-counters.js";
export { createRealDocker } from "./real/docker.js";
export { createHardwareDriver } from "./real/hardware.js";
export { createRealHostShell } from "./real/host-exec.js";
export { createRealLan } from "./real/lan.js";
export { createRealVm } from "./real/libvirt.js";
export { createRealMetrics } from "./real/metrics.js";
export { type OpsFactsDeps, readOpsFacts } from "./real/ops-facts.js";
export { createRealTailscale } from "./real/tailscale.js";
export {
	createRealTerminal,
	HOST_TMUX_CONF,
	isTmuxMissing,
	VM_TMUX_CONF,
} from "./real/terminal.js";
export {
	createRealUnits,
	GATEWAY_UNITS,
	type NeoUnit,
} from "./real/units.js";
export { resolveCoolifyFolders } from "./remote/coolify.js";
export {
	createLoginGates,
	type LoginGates,
	loginGates,
} from "./remote/login-gate.js";
export { parseProjects, parseStandalone } from "./remote/parse.js";
export { createRealRemote, type RealRemoteOptions } from "./remote/real.js";
export { runSsh, type SshRunOptions } from "./remote/run-ssh.js";
export {
	type InstallServerKeyOptions,
	installServerKey,
	type KeyForwardingOutcome,
	removeServerKey,
	SERVER_FORWARD_KEY_OPTIONS,
	SERVER_KEY_OPTIONS,
	type ServerFacts,
	type ServerTestDeps,
	setServerKeyForwarding,
	testServer,
} from "./remote/server-key-install.js";
export {
	checkServerHop,
	classifyServerFailure,
	closedAfterTyped,
	type HostKeyProbe,
	isServerAddress,
	type LoginRefusal,
	loginMethodsOf,
	makeServerSshFiles,
	NOT_SHOWN,
	probeServerHostKey,
	type ServerAuthReport,
	type ServerEndpoint,
	type ServerExecResult,
	type ServerHop,
	type ServerSignIn,
	ServerSignInError,
	type ServerSshCall,
	type ServerSshDeps,
	type ServerSshFiles,
	type ServerSshOptions,
	type ServerWords,
	serverFailureText,
	serverSshArgs,
	serverSshConfig,
	serverSshEnv,
	silentAfterTyped,
	TypedPasswordError,
	withoutServerWords,
} from "./remote/server-ssh.js";
export {
	createRealSshServers,
	type RealSshServersOptions,
} from "./remote/server-ssh-driver.js";
export { describeRsyncFailure, RSYNC_STATS } from "./remote/ssh.js";
export {
	type RemoteConn,
	type RemoteDisk,
	RemoteError,
	type RemoteErrorKind,
	type RemoteExecOptions,
	type RemoteExecResult,
	type RemoteFacts,
	type RemoteHostKey,
	type RemoteListing,
	type RemoteProject,
	type RemotePullSpec,
	type RemotePushSpec,
	type RemoteRights,
	type RemoteServerDriver,
	type RemoteStandalone,
	type RemoteTransferIo,
	type RemoteVolume,
	type RemoteVolumeMount,
} from "./remote/types.js";
export { SOCKET_PATH, SOCKET_PATH_MAX } from "./script.js";
export {
	SftpClient,
	SftpConnectionError,
	type SftpConnectionReason,
	type SftpEntry,
	type SftpFeatures,
	type SftpFileWriter,
	type SftpFsStat,
	type SftpIo,
	type SftpKind,
	type SftpLimits,
	type SftpListing,
	type SftpOptions,
	type SftpReadOptions,
	type SftpStat,
	SftpStatusError,
	type SftpStatusReason,
	type SftpWriteOptions,
} from "./sftp/client.js";
export {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
	type HostileMode,
} from "./sftp/fake-server.js";

export interface HostOptions {
	/** The Tailscale CLI (`NEO_TAILSCALE_BIN`) and its exec seam for the real host. */
	tailscale?: { bin?: string; exec?: HostExec };
	/** neo-helper's socket (`NEO_HELPER_SOCKET`) for the real host. */
	helper?: RealHelperOptions;
	/** Caddy's admin socket (`NEO_CADDY_SOCKET`) and binary for the real host. */
	caddy?: RealCaddyOptions;
	/** The systemctl seam of the gateway's units for the real host. */
	units?: RealUnitsOptions;
	/** Root of the /proc and /sys tree for the real host. Defaults to "/". */
	root?: string;
	/** What the real terminal driver logs in with: `NEO_LOGIN_USER` and the vault's `SshIdentity`. */
	terminal?: { loginUser: string; identity: HostSshIdentity };
	/** The libvirt adapter's seams and switches (tests inject `exec` and `spawn`). */
	vm?: RealVmOptions;
	/** The Docker adapter's seams (tests inject `exec` and `spawn`). */
	docker?: RealDockerOptions;
	/** The mock Docker driver's switches. */
	mockDocker?: MockDockerOptions;
	/** The mock VM driver's switches (the pool size for the "below the reserve" screens). */
	mockVm?: MockVmOptions;
	/** The mock host's scripted flows (default: two flows of one container). */
	mockNetflows?: MockFlowOptions;
	/** The mock host's scripted LAN (clock and wake delay for tests). */
	mockLan?: MockLanOptions;
	/** The mock helper's switches (the folder its NFS shares are made in). */
	mockHelper?: MockHelperOptions;
}

// The real host without a login user and identity: every call says what is missing.
const unconfigured = () =>
	Promise.reject(
		new Error(
			"the real terminal driver needs a login user and an ssh identity",
		),
	);
const unconfiguredTerminal: TerminalDriver = {
	ensure: unconfigured,
	list: unconfigured,
	has: unconfigured,
	adopt: unconfigured,
	attach: unconfigured,
	kill: unconfigured,
	capture: unconfigured,
};

export function createHost(
	env: { NEO_HOST: "mock" | "real" },
	options: HostOptions = {},
): HostDrivers {
	if (env.NEO_HOST === "real") {
		const tailscale = createRealTailscale(options.tailscale ?? {});
		const docker = createRealDocker(options.docker ?? {});
		// no other box until one is adopted and attached
		const dockers = createBoxedDocker({ local: () => docker });
		return {
			metrics: createRealMetrics({ root: options.root }),
			activity: createRealActivity({ root: options.root }),
			hardware: createHardwareDriver({ root: options.root }),
			// The containers are targets too: a shell in one is `docker exec -it` in a pty of neo, not a tmux session.
			terminal: withContainerShells({
				inner: options.terminal
					? createRealTerminal(options.terminal)
					: unconfiguredTerminal,
				docker,
				spawnShell: dockerShellSpawner(options.docker ?? {}),
				boxes: dockers,
			}),
			// box 1 only until a box is adopted: with no other box every call is the local driver's
			vm: createCompositeVm({ local: createRealVm(options.vm ?? {}) }),
			docker,
			dockers,
			tailscale,
			helper: createRealHelper(options.helper ?? {}),
			caddy: createRealCaddy(options.caddy ?? {}),
			units: createRealUnits(options.units ?? {}),
			addresses: createRealAddresses({ tailscale }),
			time: createRealTime({ root: options.root }),
			netflows: { scripted: null },
			lan: createRealLan({ root: options.root }),
			remote: createRealRemote(),
			sshServers: createRealSshServers(),
			opsFacts: () => readOpsFacts("panel"),
			...(options.terminal && {
				shell: createRealHostShell(options.terminal),
			}),
		};
	}
	// One store for the mock helper (writes) and the mock Tailscale (reads), also when the caller passes its own.
	const advertisedRoutes =
		options.mockHelper?.tailscaleRoutes ?? createMockAdvertisedRoutes();
	// ... and one for the clock, the zone and the name.
	const hostSettings =
		options.mockHelper?.hostSettings ?? createMockHostSettings();
	const tailscale = createMockTailscale({ routes: advertisedRoutes });
	const vm = createMockVm(options.mockVm);
	const docker = createMockDocker(options.mockDocker);
	// One script for the mock helper (processes and their files) and the mock NFS tables, so that they agree.
	const processes = createProcessScenario(options.mockHelper?.now ?? Date.now);
	const dockers = createBoxedDocker({ local: () => docker });
	// one set of pretend servers: what a session and what a test sees of them is the same
	const sshServers = createMockSshServers();
	const services = createMockServices();
	return {
		metrics: createMockMetrics(),
		activity: createMockActivity({ docker, vm, processes }),
		hardware: createMockHardware(),
		terminal: withContainerShells({
			inner: createMockTerminal(Date.now, {
				sshServers,
				// dev only: two pretend machines that answer slowly or stop answering
				laggingMachines: process.env.NEO_MOCK_SLOW_TERMINAL === "1",
			}),
			docker,
			spawnShell: localShellSpawner(),
			boxes: dockers,
		}),
		vm: createCompositeVm({ local: vm }),
		docker,
		dockers,
		tailscale,
		helper: createMockHelper({
			...options.mockHelper,
			processes,
			vm,
			onOps: services.on,
			// After the spread: an explicit `undefined` in the options must not split the store from the mock Tailscale.
			tailscaleRoutes: advertisedRoutes,
			hostSettings,
		}),
		caddy: createMockCaddy(),
		units: createMockUnits(),
		addresses: createMockAddresses({ tailscale }),
		time: createMockTime(hostSettings),
		qemuImg: mockQemuImg,
		netflows: createMockNetflows(options.mockNetflows),
		lan: createMockLan(options.mockLan),
		remote: createMockRemote(),
		sshServers,
		opsFacts: services.facts,
	};
}
