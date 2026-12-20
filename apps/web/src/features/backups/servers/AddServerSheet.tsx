import {
	type RemoteContainerView,
	type RemoteProjectView,
	type ServerAddInput,
	ServerAddress,
	type ServerContainerConfig,
	ServerName,
	ServerPort,
	type ServerProjectConfig,
	type ServerRef,
	type ServerTestResult,
	SshUser,
} from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { useDefaultsAll } from "../queries";
import { scheduleLine } from "../shell/model";
import {
	backUpAllWords,
	containerConfigOf,
	containerTitle,
	databaseWords,
	projectConfigOf,
	projectTitle,
	RSYNC_MISSING_HERE,
	rightsWarnings,
	rightsWords,
	VAULT_COMMAND,
	VAULT_OFF,
} from "./model";
import { ContainerLines, ProjectLines } from "./parts";
import {
	usePublicKey,
	useRemoteContainers,
	useRemoteProjects,
	useServerActions,
	useServers,
} from "./queries";
import { RemoteBrowser } from "./RemoteBrowser";

/** The "Add a server" sheet (B6). Buttons that open it check `available`. */
export const available = true;

const STEPS = ["Connect", "What", "Confirm"] as const;

type Draft = {
	name: string;
	address: string;
	port: string;
	user: string;
};

const EMPTY: Draft = { name: "", address: "", port: "22", user: "" };

/**
 * Add a server in three steps: connect (neo's key, the test, the host key the owner looks at), what to back up (folders picked over
 * SSH, compose projects and other containers found there), confirm. Nothing is saved until the last step; no password is asked for or stored.
 */
export function AddServerSheet({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	if (!open) return null;
	return <Sheet onClose={() => onOpenChange(false)} />;
}

function Sheet({ onClose }: { onClose: () => void }) {
	const toast = useToast();
	const { test, add } = useServerActions();
	const servers = useServers();
	const key = usePublicKey();
	const defaults = useDefaultsAll();
	const [step, setStep] = useState(0);
	const [draft, setDraft] = useState<Draft>(EMPTY);
	const [seen, setSeen] = useState<ServerTestResult | null>(null);
	const [trusted, setTrusted] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<ServerTestResult | null>(null);
	const [folders, setFolders] = useState<string[]>([]);
	const [chosen, setChosen] = useState<Record<string, ServerProjectConfig>>({});
	const [chosenContainers, setChosenContainers] = useState<
		Record<string, ServerContainerConfig>
	>({});
	// how the ticked projects are called (Coolify's names), for the last step
	const [titles, setTitles] = useState<Record<string, string>>({});
	const [now, setNow] = useState(true);
	const [error, setError] = useState<string>();

	const change = (next: Partial<Draft>) => {
		setDraft((d) => ({ ...d, ...next }));
		if (
			next.address !== undefined ||
			next.port !== undefined ||
			next.user !== undefined
		) {
			// another server, another key: what was tested and trusted is not valid for it
			setSeen(null);
			setTrusted(null);
			setOutcome(null);
		}
	};

	const address = ServerAddress.safeParse(draft.address.trim());
	const port = ServerPort.safeParse(Number(draft.port));
	const user = SshUser.safeParse(draft.user.trim());
	const name = ServerName.safeParse(draft.name);
	const fieldsOk = address.success && port.success && user.success;
	const remote: ServerRef | null =
		fieldsOk && trusted
			? {
					address: address.data,
					port: port.data,
					user: user.data,
					trustedFingerprint: trusted as never,
				}
			: null;

	const run = async (fingerprint?: string) => {
		if (!address.success || !port.success || !user.success) return;
		setError(undefined);
		try {
			const result = await test.mutateAsync({
				address: address.data,
				port: port.data,
				user: user.data,
				...(fingerprint ? { trustedFingerprint: fingerprint as never } : {}),
			});
			if (fingerprint && result.hostKey?.state === "new" && !result.ok) {
				// the server offers another key than the one that was looked at: look again before anything is trusted
				setTrusted(null);
				setOutcome(null);
				setSeen(result);
			} else if (fingerprint) setOutcome(result);
			else setSeen(result);
		} catch (cause) {
			setError(errorText(cause));
		}
	};

	const connected = outcome?.ok === true && trusted !== null;
	const problem =
		step === 0
			? !name.success
				? "Give the server a name."
				: !fieldsOk
					? "Fill in the address, the port and the user."
					: !connected
						? "Test the connection first."
						: null
			: step === 1
				? folders.length +
						Object.keys(chosen).length +
						Object.keys(chosenContainers).length ===
					0
					? "Pick a folder, a compose project or a container."
					: null
				: servers.data?.localRsync === false
					? RSYNC_MISSING_HERE
					: null;

	const start = async () => {
		if (!name.success || !address.success || !port.success || !user.success)
			return;
		if (!trusted) return;
		setError(undefined);
		const input: ServerAddInput = {
			name: name.data,
			address: address.data,
			port: port.data,
			user: user.data,
			trustedFingerprint: trusted as never,
			...(folders.length > 0
				? { folders: { paths: folders as never, excludes: [] } }
				: {}),
			projects: Object.values(chosen),
			containers: Object.values(chosenContainers),
			backupNow: now,
		};
		try {
			const done = await add.mutateAsync(input);
			toast(
				now
					? `${done.server.name} is added; its first backups are running`
					: `${done.server.name} is added`,
				{ kind: "success" },
			);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title="Add a server"
			subtitle="Back up another server over SSH"
			icon="server"
			size="lg"
			phone="full"
			footer={
				<>
					{step === 0 ? (
						<Button onClick={onClose}>Cancel</Button>
					) : (
						<Button onClick={() => setStep(step - 1)}>Back</Button>
					)}
					{step < 2 ? (
						<Button
							variant="primary"
							{...(problem ? { disabledReason: problem } : {})}
							onClick={() => setStep(step + 1)}
						>
							Next
						</Button>
					) : (
						<Button
							variant="primary"
							icon="plus"
							loading={add.isPending}
							{...(problem ? { disabledReason: problem } : {})}
							onClick={() => void start()}
						>
							Add the server
						</Button>
					)}
				</>
			}
		>
			<div className="stack-12" data-testid="bk-add-server" data-step={step}>
				<ol className="bk-dots" aria-label="Steps">
					{STEPS.map((label, i) => (
						<li
							key={label}
							className={i === step ? "on" : i < step ? "done" : ""}
							aria-current={i === step ? "step" : undefined}
						>
							<span className="n">
								{i < step ? <Icon name="check" size="xs" /> : i + 1}
							</span>
							<span className="t">{label}</span>
						</li>
					))}
				</ol>
				<div className="bk-stepbody">
					{step === 0 ? (
						<ConnectStep
							draft={draft}
							change={change}
							keyState={key}
							fieldsOk={fieldsOk}
							seen={seen}
							trusted={trusted}
							outcome={outcome}
							testing={test.isPending}
							onLook={() => void run()}
							onTrust={() => {
								const fingerprint = seen?.hostKey?.fingerprint;
								if (!fingerprint) return;
								setTrusted(fingerprint);
								void run(fingerprint);
							}}
							onAgain={() => trusted && void run(trusted)}
						/>
					) : step === 1 && remote ? (
						<WhatStep
							remote={remote}
							folders={folders}
							setFolders={setFolders}
							chosen={chosen}
							setChosen={setChosen}
							chosenContainers={chosenContainers}
							setChosenContainers={setChosenContainers}
							setTitles={setTitles}
						/>
					) : step === 2 ? (
						<ConfirmStep
							draft={draft}
							folders={folders}
							chosen={chosen}
							chosenContainers={chosenContainers}
							titles={titles}
							now={now}
							setNow={setNow}
							schedule={
								defaults.data
									? scheduleLine(
											{ mode: "defaults", ...defaults.data["folders-servers"] },
											true,
										)
									: null
							}
							rsyncMissing={servers.data?.localRsync === false}
						/>
					) : null}
				</div>
				{error ? (
					<Banner kind="error" title="The server was not added">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

function ConnectStep({
	draft,
	change,
	keyState,
	fieldsOk,
	seen,
	trusted,
	outcome,
	testing,
	onLook,
	onTrust,
	onAgain,
}: {
	draft: Draft;
	change: (next: Partial<Draft>) => void;
	keyState: ReturnType<typeof usePublicKey>;
	fieldsOk: boolean;
	seen: ServerTestResult | null;
	trusted: string | null;
	outcome: ServerTestResult | null;
	testing: boolean;
	onLook: () => void;
	onTrust: () => void;
	onAgain: () => void;
}) {
	const publicKey = keyState.data;
	const shownKey = trusted === null ? seen?.hostKey : null;
	return (
		<>
			<p className="bk-q">The server</p>
			<div className="bk-row2">
				<Field label="Name in neod" htmlFor="bk-srv-name">
					<Input
						id="bk-srv-name"
						mono
						spellCheck={false}
						placeholder="example-server"
						value={draft.name}
						onChange={(event) => change({ name: event.target.value })}
					/>
				</Field>
				<Field label="Address" htmlFor="bk-srv-address">
					<Input
						id="bk-srv-address"
						mono
						spellCheck={false}
						autoComplete="off"
						placeholder="backup.example.org"
						value={draft.address}
						onChange={(event) => change({ address: event.target.value })}
					/>
				</Field>
			</div>
			<div className="bk-row2">
				<Field label="SSH port" htmlFor="bk-srv-port">
					<Input
						id="bk-srv-port"
						mono
						inputMode="numeric"
						value={draft.port}
						onChange={(event) => change({ port: event.target.value })}
					/>
				</Field>
				<Field
					label="User"
					htmlFor="bk-srv-user"
					help="A user that can read the folders and run docker. Root or passwordless sudo is needed for volumes and for stopping a project or container."
				>
					<Input
						id="bk-srv-user"
						mono
						spellCheck={false}
						autoComplete="off"
						placeholder="backup"
						value={draft.user}
						onChange={(event) => change({ user: event.target.value })}
					/>
				</Field>
			</div>
			<p className="bk-q">neod's key</p>
			{keyState.isPending ? (
				<Skeleton lines={3} />
			) : keyState.isError ? (
				<Banner kind="error" title="Could not read neod's key">
					{errorText(keyState.error)}
				</Banner>
			) : publicKey?.available && publicKey.publicKey ? (
				<>
					<p className="bk-p dim">
						neod logs in with its own SSH key. No password is stored. Add this
						public key to <span className="mono">~/.ssh/authorized_keys</span>{" "}
						of {draft.user.trim() || "the user"} on the server (this one line
						does it, run as that user):
					</p>
					<CodeBlock
						lang="sh"
						title="neod's public key"
						code={publicKey.command ?? publicKey.publicKey}
					/>
					{publicKey.fingerprint ? (
						<p className="bk-help">Key fingerprint: {publicKey.fingerprint}</p>
					) : null}
				</>
			) : (
				<Banner kind="warn" title="neod has no key yet">
					{VAULT_OFF}
					<code className="mono"> {VAULT_COMMAND}</code>
				</Banner>
			)}
			<div className="bk-test">
				<Button
					icon="plug"
					loading={testing}
					{...(!fieldsOk
						? { disabledReason: "Fill in the address, the port and the user." }
						: !publicKey?.available
							? { disabledReason: "neod has no key yet." }
							: {})}
					onClick={trusted ? onAgain : onLook}
				>
					{trusted || seen ? "Test again" : "Test the connection"}
				</Button>
			</div>
			{seen && !trusted ? (
				seen.hostKey ? (
					<Banner
						kind={seen.hostKey.state === "new" ? "info" : "warn"}
						title="Is this the server's host key?"
						action={
							<Button size="sm" variant="primary" onClick={onTrust}>
								Trust this key and test
							</Button>
						}
					>
						neod has not talked to this server before. Its host key is{" "}
						<span className="mono" data-testid="bk-host-fp">
							{shownKey?.fingerprint}
						</span>{" "}
						({shownKey?.type}). Compare it with the key on the server (
						<span className="mono">
							ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub
						</span>
						). neod remembers it and refuses a different one later.
					</Banner>
				) : (
					<Banner kind="error" title="Could not connect">
						{seen.error ?? "The server did not answer."}
					</Banner>
				)
			) : null}
			{outcome ? (
				outcome.ok ? (
					<>
						<Banner kind="success" title={`Connected as ${draft.user.trim()}`}>
							{rightsWords(outcome.rights, outcome.system).join(" · ")}. Host
							key {outcome.hostKey?.fingerprint}.
						</Banner>
						{rightsWarnings(outcome).map((w) => (
							<Banner kind="warn" key={w}>
								{w}
							</Banner>
						))}
					</>
				) : (
					<Banner kind="error" title="Could not connect">
						{outcome.error ?? "The server did not accept neod's key."}
					</Banner>
				)
			) : null}
		</>
	);
}

/** How a ticked container is called in the last step (a project's id can not hold a colon). */
const containerKey = (name: string): string => `c:${name}`;

function WhatStep({
	remote,
	folders,
	setFolders,
	chosen,
	setChosen,
	chosenContainers,
	setChosenContainers,
	setTitles,
}: {
	remote: ServerRef;
	folders: string[];
	setFolders: (paths: string[]) => void;
	chosen: Record<string, ServerProjectConfig>;
	setChosen: (next: Record<string, ServerProjectConfig>) => void;
	chosenContainers: Record<string, ServerContainerConfig>;
	setChosenContainers: (next: Record<string, ServerContainerConfig>) => void;
	setTitles: (
		update: (titles: Record<string, string>) => Record<string, string>,
	) => void;
}) {
	const projects = useRemoteProjects(remote);
	const containers = useRemoteContainers(remote);
	const toggle = (view: RemoteProjectView, on: boolean) => {
		const next = { ...chosen };
		if (on) next[view.project] = projectConfigOf(view);
		else delete next[view.project];
		setChosen(next);
		if (on)
			setTitles((t) => ({ ...t, [view.project]: projectTitle(view).title }));
	};
	const toggleContainer = (view: RemoteContainerView, on: boolean) => {
		const next = { ...chosenContainers };
		if (on) next[view.name] = containerConfigOf(view);
		else delete next[view.name];
		setChosenContainers(next);
		if (on)
			setTitles((t) => ({
				...t,
				[containerKey(view.name)]: containerTitle(view).title,
			}));
	};
	const foundProjects = projects.data ?? [];
	const foundContainers = containers.data ?? [];
	const found = foundProjects.length + foundContainers.length;
	// everything that was found, ticked as one by one: volumes, binds, the folder and the databases with their dumps
	const all = () => {
		const nextProjects = { ...chosen };
		for (const view of foundProjects)
			nextProjects[view.project] = projectConfigOf(view);
		setChosen(nextProjects);
		const nextContainers = { ...chosenContainers };
		for (const view of foundContainers)
			nextContainers[view.name] = containerConfigOf(view);
		setChosenContainers(nextContainers);
		setTitles((t) => ({
			...t,
			...Object.fromEntries(
				foundProjects.map((view) => [view.project, projectTitle(view).title]),
			),
			...Object.fromEntries(
				foundContainers.map((view) => [
					containerKey(view.name),
					containerTitle(view).title,
				]),
			),
		}));
	};
	return (
		<>
			<p className="bk-q">Folders</p>
			<RemoteBrowser remote={remote} selected={folders} onChange={setFolders} />
			{found > 0 ? (
				<div className="bk-test">
					<Button
						icon="check"
						data-testid="bk-back-up-all"
						{...(foundProjects.every((view) => view.project in chosen) &&
						foundContainers.every((view) => view.name in chosenContainers)
							? { disabledReason: "Everything found is ticked already." }
							: {})}
						onClick={all}
					>
						{backUpAllWords(found)}
					</Button>
				</div>
			) : null}
			<p className="bk-q">Docker compose projects</p>
			{projects.isPending ? (
				<Skeleton kind="rows" lines={2} />
			) : projects.isError ? (
				<Banner kind="warn" title="Could not look for compose projects">
					{errorText(projects.error)} Folders can still be backed up.
				</Banner>
			) : projects.data.length === 0 ? (
				<p className="bk-p dim">
					No compose project found on this server (Docker did not list one).
				</p>
			) : (
				<div className="bk-projs" data-testid="bk-remote-projects">
					{projects.data.map((view) => (
						<Checkbox
							key={view.project}
							label={projectTitle(view).title}
							checked={view.project in chosen}
							onChange={(event) => toggle(view, event.target.checked)}
							desc={
								<ProjectLines
									view={view}
									more={`${view.services.length} ${view.services.length === 1 ? "container" : "containers"}${
										view.databases.length > 0
											? ` · Database found: ${databaseWords(view)}. Dumped before the files.`
											: " · No database found."
									}`}
								/>
							}
						/>
					))}
				</div>
			)}
			<p className="bk-help">
				A project is backed up with its volumes, bind mounts and compose folder.
				You can change that later on its What is included tab.
			</p>
			<p className="bk-q">Other containers</p>
			{containers.isPending ? (
				<Skeleton kind="rows" lines={2} />
			) : containers.isError ? (
				<Banner kind="warn" title="Could not look for other containers">
					{errorText(containers.error)}
				</Banner>
			) : containers.data.length === 0 ? (
				<p className="bk-p dim">
					No container found that was started without Compose (with docker run).
				</p>
			) : (
				<div className="bk-projs" data-testid="bk-remote-containers">
					{containers.data.map((view) => (
						<Checkbox
							key={view.name}
							label={containerTitle(view).title}
							checked={view.name in chosenContainers}
							onChange={(event) => toggleContainer(view, event.target.checked)}
							desc={
								<ContainerLines
									view={view}
									more={`${view.running ? "Running" : "Stopped"}${
										view.databases.length > 0
											? ` · Database found: ${databaseWords(view)}. Dumped before the files.`
											: " · No database found."
									}`}
								/>
							}
						/>
					))}
				</div>
			)}
			<p className="bk-help">
				These containers were started by hand, not by Compose. One is backed up
				with its volumes and bind mounts.
			</p>
		</>
	);
}

function ConfirmStep({
	draft,
	folders,
	chosen,
	chosenContainers,
	titles,
	now,
	setNow,
	schedule,
	rsyncMissing,
}: {
	draft: Draft;
	folders: string[];
	chosen: Record<string, ServerProjectConfig>;
	chosenContainers: Record<string, ServerContainerConfig>;
	titles: Record<string, string>;
	now: boolean;
	setNow: (now: boolean) => void;
	schedule: string | null;
	rsyncMissing: boolean;
}) {
	const projects = Object.values(chosen);
	const containers = Object.values(chosenContainers);
	return (
		<>
			<p className="bk-q">Check and confirm</p>
			{rsyncMissing ? (
				<Banner kind="error" title="rsync is missing on this host">
					{RSYNC_MISSING_HERE}
				</Banner>
			) : null}
			<Kv
				items={[
					{
						k: "Server",
						value: `${draft.name.trim()} · ${draft.user.trim()}@${draft.address.trim()}:${draft.port}`,
					},
					{
						k: "Folders",
						value: folders.length > 0 ? folders.join(", ") : "None",
						mono: folders.length > 0,
					},
					{
						k: "Compose projects",
						value:
							projects.length > 0
								? projects
										.map(
											(p) =>
												`${titles[p.project] ?? p.project}${(p.dumps ?? []).length > 0 ? " (with a database dump)" : ""}`,
										)
										.join(", ")
								: "None",
					},
					{
						k: "Other containers",
						value:
							containers.length > 0
								? containers
										.map(
											(c) =>
												`${titles[containerKey(c.container)] ?? c.container}${(c.dumps ?? []).length > 0 ? " (with a database dump)" : ""}`,
										)
										.join(", ")
								: "None",
					},
					{ k: "Schedule", value: schedule ?? "…" },
					{
						k: "Goes to",
						value:
							"The encrypted repository, deduplicated with everything else. A copy of the server's files is kept on this machine, only to take the snapshot from.",
					},
				]}
			/>
			<Checkbox
				label="Back up now as well"
				desc="So the first backup does not wait for the schedule."
				checked={now}
				onChange={(event) => setNow(event.target.checked)}
			/>
		</>
	);
}
