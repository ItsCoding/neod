import {
	ANONYMOUS_VOLUME,
	type BackupItemView,
	HostFolderExclude,
	type ItemConfig,
	RemoteCommand,
	type ServerContainerConfig,
	type ServerFoldersConfig,
	type ServerProjectConfig,
	volumeTitle,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Switch } from "@/components/ui/fields";
import { FullAccessOnly } from "@/features/access/FullAccessOnly";
import { useFollowing } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { useConfigChange, useItemConfig } from "../../queries";
import { RemoteFolderPicker } from "../../servers/RemoteFolderPicker";
import { formatDateTime } from "../../shell/format";
import { LoadError } from "../../shell/parts";
import { DumpsSection } from "./DumpsSection";

const serverOf = (item: BackupItemView) => item.group.replace(/^server:/, "");

/** What the last backup or scan saw of a volume or a folder, after what it is. */
const seenWords = (
	part: { isNew?: boolean | undefined; gone?: boolean | undefined },
	/** What is true of a part that could not be copied. */
	gone: string,
) =>
	part.gone ? ` · ${gone}` : part.isNew ? " · New: found on the server" : "";

/** Takes an entry off the list: one that is switched off and no longer on the server. */
function Unlist({
	name,
	pending,
	onClick,
}: {
	name: string;
	pending: boolean;
	onClick: () => void;
}) {
	return (
		<Button
			size="sm"
			variant="ghost"
			icon="trash"
			aria-label={`Remove ${name} from the list`}
			disabled={pending}
			onClick={onClick}
		>
			Remove
		</Button>
	);
}

/** The folders of a server's "Folders" item: the list, Add folders… (browsed over SSH), and the patterns left out. */
export function ServerFoldersIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const change = useConfigChange(item.id);
	const [picking, setPicking] = useState(false);
	const [pattern, setPattern] = useState("");
	if (config.isError && !config.data)
		return (
			<LoadError
				title="Could not load what is backed up"
				error={config.error}
				onRetry={() => void config.refetch()}
			/>
		);
	if (config.data?.kind !== "server-folders")
		return <Skeleton kind="rows" lines={2} />;
	const c: ServerFoldersConfig & { kind: "server-folders" } = config.data;
	const set = (next: Partial<ServerFoldersConfig>) =>
		change.mutate({ ...c, ...next });
	const patternOk = HostFolderExclude.safeParse(pattern.trim()).success;
	return (
		<div className="bk-inc">
			<Card
				title="Folders on the server"
				subtitle={`${c.paths.length} ${c.paths.length === 1 ? "folder is" : "folders are"} backed up. They are read over SSH; a backup never changes them.`}
				actions={
					<Button size="sm" icon="plus" onClick={() => setPicking(true)}>
						Add folders…
					</Button>
				}
			>
				<div className="lst bk-sws">
					{c.paths.map((path) => (
						<div className="bk-ir" key={path}>
							<span className="r-main">
								<b className="mono">{path}</b>
								<i>On the server · read-only</i>
							</span>
							<Button
								size="sm"
								variant="ghost"
								icon="trash"
								aria-label={`Remove ${path}`}
								{...(c.paths.length === 1
									? { disabledReason: "An item needs at least one folder." }
									: {})}
								onClick={() =>
									set({ paths: c.paths.filter((p) => p !== path) })
								}
							>
								Remove
							</Button>
						</div>
					))}
				</div>
				{change.isError ? (
					<Banner kind="error" title="The folders were not changed">
						{change.error.message}
					</Banner>
				) : null}
			</Card>
			<Card
				title="Left out"
				subtitle="rsync patterns for names and folders a backup skips, for example *.tmp or node_modules."
			>
				{c.excludes.length > 0 ? (
					<div className="lst bk-sws">
						{c.excludes.map((exclude) => (
							<div className="bk-ir" key={exclude}>
								<span className="r-main">
									<b className="mono">{exclude}</b>
								</span>
								<Button
									size="sm"
									variant="ghost"
									icon="trash"
									aria-label={`Stop leaving out ${exclude}`}
									onClick={() =>
										set({ excludes: c.excludes.filter((e) => e !== exclude) })
									}
								>
									Remove
								</Button>
							</div>
						))}
					</div>
				) : (
					<p className="bk-p dim">Nothing is left out.</p>
				)}
				<form
					className="row g8 bk-addrow"
					onSubmit={(event) => {
						event.preventDefault();
						const next = pattern.trim();
						if (!patternOk || c.excludes.includes(next)) return;
						set({ excludes: [...c.excludes, next] });
						setPattern("");
					}}
				>
					<Field label="Leave out" htmlFor="bk-exclude">
						<Input
							id="bk-exclude"
							mono
							placeholder="*.tmp"
							value={pattern}
							onChange={(event) => setPattern(event.target.value)}
						/>
					</Field>
					<Button type="submit" icon="plus" disabled={!patternOk}>
						Leave out
					</Button>
				</form>
			</Card>
			<RemoteFolderPicker
				serverId={serverOf(item)}
				taken={c.paths}
				open={picking}
				onOpenChange={setPicking}
				onPick={(picked) =>
					set({
						paths: [
							...new Set([...c.paths, ...picked]),
						] as ServerFoldersConfig["paths"],
					})
				}
			/>
		</div>
	);
}

/**
 * What a compose project of a server, or a container that Compose did not start, backs up: its volumes, bind mounts (outside the
 * project folder), the project folder (a project's), the databases' dumps, whether it is stopped meanwhile, and the commands that
 * run on the server before and after.
 */
export function ServerProjectIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const change = useConfigChange(item.id);
	if (config.isError && !config.data)
		return (
			<LoadError
				title="Could not load what is backed up"
				error={config.error}
				onRetry={() => void config.refetch()}
			/>
		);
	if (
		config.data?.kind !== "server-project" &&
		config.data?.kind !== "server-container"
	)
		return <Skeleton kind="rows" lines={2} />;
	const c = config.data;
	const what = c.kind === "server-container" ? "container" : "project";
	const projectDir = c.kind === "server-project" ? c.projectDir : null;
	const set = (next: Partial<ServerProjectConfig | ServerContainerConfig>) =>
		change.mutate({ ...c, ...next } as ItemConfig);
	const volumesOn = c.volumes.filter((v) => v.enabled).length;
	return (
		<div className="bk-inc">
			{c.changes ? (
				<Banner
					kind="info"
					title={`Changed by neod, last on ${formatDateTime(c.changes.at)}`}
				>
					{c.changes.lines.map((line) => (
						<div key={line}>{line}.</div>
					))}
				</Banner>
			) : null}
			<Card
				title="Volumes"
				subtitle={
					c.volumes.length > 0
						? `${volumesOn} of ${c.volumes.length} are backed up. They are read from their folder on the server, which needs root or passwordless sudo.`
						: `This ${what} keeps nothing in volumes.`
				}
			>
				{c.volumes.length === 0 ? (
					<p className="bk-p dim">
						{c.bindMounts.length > 0
							? `This ${what} keeps its data in bind mounts (below).`
							: `This ${what} keeps nothing in volumes.`}
					</p>
				) : (
					<div className="lst bk-sws">
						{c.volumes.map((volume) => (
							<div className="bk-ir" key={volume.name}>
								<span className="r-main">
									{ANONYMOUS_VOLUME.test(volume.name) ? (
										<>
											<b>{volumeTitle(volume)}</b>
											<i className="mono">{volume.name}</i>
											<i>
												Docker volume on the server
												{seenWords(volume, "Cannot be copied now")}
											</i>
										</>
									) : (
										<>
											<b className="mono">{volume.name}</b>
											<i>
												Docker volume on the server
												{seenWords(volume, "Cannot be copied now")}
											</i>
										</>
									)}
								</span>
								{volume.gone && !volume.enabled ? (
									<Unlist
										name={volumeTitle(volume)}
										pending={change.isPending}
										onClick={() =>
											set({
												volumes: c.volumes.filter(
													(v) => v.name !== volume.name,
												),
											})
										}
									/>
								) : null}
								<Switch
									aria-label={`Back up volume ${volumeTitle(volume)}`}
									checked={volume.enabled}
									disabled={change.isPending}
									onChange={(event) =>
										set({
											volumes: c.volumes.map((v) =>
												v.name === volume.name
													? { ...v, enabled: event.target.checked }
													: v,
											),
										})
									}
								/>
							</div>
						))}
					</div>
				)}
			</Card>
			{c.bindMounts.length > 0 ? (
				<Card
					title="Bind mounts"
					subtitle={
						what === "container"
							? "Folders of the server that the container uses directly."
							: "Folders of the server that the containers use directly, outside the project folder."
					}
				>
					<div className="lst bk-sws">
						{c.bindMounts.map((mount) => (
							<div className="bk-ir" key={mount.source}>
								<span className="r-main">
									<b className="mono">{mount.source}</b>
									<i>
										Folder on the server
										{seenWords(mount, "Not on the server any more")}
									</i>
								</span>
								{mount.gone && !mount.enabled ? (
									<Unlist
										name={mount.source}
										pending={change.isPending}
										onClick={() =>
											set({
												bindMounts: c.bindMounts.filter(
													(m) => m.source !== mount.source,
												),
											})
										}
									/>
								) : null}
								<Switch
									aria-label={`Back up the folder ${mount.source}`}
									checked={mount.enabled}
									disabled={change.isPending}
									onChange={(event) =>
										set({
											bindMounts: c.bindMounts.map((m) =>
												m.source === mount.source
													? { ...m, enabled: event.target.checked }
													: m,
											),
										})
									}
								/>
							</div>
						))}
					</div>
				</Card>
			) : null}
			<DumpsSection itemId={item.id} />
			<Card title="The rest">
				<div className="stack-12">
					{what === "container" ? null : projectDir ? (
						<Switch
							label="Project folder"
							desc={`${projectDir.path}: the compose file, .env and the files next to them.`}
							checked={projectDir.enabled}
							disabled={change.isPending}
							onChange={(event) =>
								set({
									projectDir: {
										...projectDir,
										enabled: event.target.checked,
									},
								})
							}
						/>
					) : (
						<p className="bk-p dim">
							The server does not say where this project's compose file is, so
							the project folder is not backed up.
						</p>
					)}
					<Switch
						label={`Stop the ${what} during its backup`}
						desc={`Stops it for the copy and starts it again, whatever happens, so files are copied cleanly. The ${what} is down while the copy runs. Needs root or passwordless sudo on the server.`}
						checked={c.stopDuringBackup}
						disabled={change.isPending}
						onChange={(event) =>
							set({ stopDuringBackup: event.target.checked })
						}
					/>
				</div>
			</Card>
			<CommandsCard
				commands={c.commands}
				withheld={c.withheld ?? false}
				pending={change.isPending}
				onSave={(commands, done) =>
					change.mutate({ ...c, commands }, { onSuccess: done })
				}
			/>
			{change.isError ? (
				<Banner kind="error" title="The change was not saved">
					{change.error.message}
				</Banner>
			) : null}
		</div>
	);
}

function CommandsCard({
	commands,
	withheld,
	pending,
	onSave,
}: {
	commands: ServerProjectConfig["commands"];
	/** The stored lines are not shown at this access level. */
	withheld: boolean;
	pending: boolean;
	/** `done` runs once neod has them. */
	onSave: (commands: ServerProjectConfig["commands"], done: () => void) => void;
}) {
	// What neod is known to keep: a save that runs shows in the cache before neod has it, and is taken back if it fails.
	const read = { before: commands.before ?? "", after: commands.after ?? "" };
	const [known, setKnown] = useState(read);
	if (!pending && (known.before !== read.before || known.after !== read.after))
		setKnown(read);
	const form = useFollowing(known);
	const { before, after } = form.value;
	const set = (patch: Partial<typeof form.value>) =>
		form.set((v) => ({ ...v, ...patch }));
	const check = (line: string): string | undefined => {
		if (line.trim() === "") return undefined;
		const parsed = RemoteCommand.safeParse(line);
		return parsed.success
			? undefined
			: `The command ${parsed.error.issues[0]?.message ?? "is not valid"}`;
	};
	const problem = check(before) ?? check(after);
	const dirty = before !== known.before || after !== known.after;
	useKeepMounted(dirty);
	// what was typed here stays on screen, whatever level is read meanwhile
	if (withheld && !dirty)
		return (
			<FullAccessOnly>
				The commands on the server are shown only with full access.
			</FullAccessOnly>
		);
	return (
		<Card
			title="Commands on the server"
			subtitle="One line each, run on the server as the SSH user in a shell, at most 10 minutes. The before command runs first: when it fails the backup is skipped and the run is failed. The after command runs at the end, also then."
		>
			<div className="stack-12">
				<Field
					label="Before the backup"
					htmlFor="bk-cmd-before"
					optional
					{...(check(before) ? { error: check(before) as string } : {})}
				>
					<Input
						id="bk-cmd-before"
						mono
						spellCheck={false}
						placeholder="docker exec app php occ maintenance:mode --on"
						value={before}
						onChange={(event) => set({ before: event.target.value })}
					/>
				</Field>
				<Field
					label="After the backup"
					htmlFor="bk-cmd-after"
					optional
					{...(check(after) ? { error: check(after) as string } : {})}
				>
					<Input
						id="bk-cmd-after"
						mono
						spellCheck={false}
						placeholder="docker exec app php occ maintenance:mode --off"
						value={after}
						onChange={(event) => set({ after: event.target.value })}
					/>
				</Field>
				<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
				<div className="row g8">
					<Button
						variant="primary"
						loading={pending}
						{...(problem
							? { disabledReason: problem }
							: !dirty
								? { disabledReason: "Nothing changed." }
								: {})}
						onClick={() => {
							const sent = form.value;
							const kept = { before: before.trim(), after: after.trim() };
							onSave(
								{
									...(kept.before ? { before: kept.before } : {}),
									...(kept.after ? { after: kept.after } : {}),
								},
								() => form.saved(sent, kept),
							);
						}}
					>
						Save the commands
					</Button>
				</div>
			</div>
		</Card>
	);
}
