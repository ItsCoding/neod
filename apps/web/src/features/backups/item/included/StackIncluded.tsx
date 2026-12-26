import {
	type BackupItemView,
	type StackItemConfig,
	UNREAD_COMPOSE,
	UNREAD_DEPLOYED,
	unnamedVolumeLabel,
} from "@neo/shared";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { useConfigChange, useItemConfig } from "../../queries";
import { LoadError } from "../../shell/parts";
import { DumpsSection } from "./DumpsSection";

const lower = (problem: string): string =>
	problem.replace(/^The (folder|saved|deployed) /, "the $1 ");

/** What the owner does about a problem, besides switching the folder off. */
const remedy = (problem: string): string => {
	if (problem === UNREAD_COMPOSE) return "repair the compose file";
	if (problem === UNREAD_DEPLOYED) return "deploy the stack again";
	return "bring the folder back";
};

/** What the line of a bind mount says: what it is, or why it is not backed up (and what happens when it is switched on). */
export function bindNote(mount: {
	enabled: boolean;
	problem?: string | null | undefined;
	file?: boolean | undefined;
}): string {
	if (mount.problem && mount.enabled)
		return `Switched on, but not backed up: ${lower(mount.problem)}. The rest of the stack is still backed up, and each run says this part is missing. Switch it off, or ${remedy(mount.problem)}.`;
	if (mount.problem) return `Not backed up: ${lower(mount.problem)}`;
	return mount.file ? "Host file" : "Host folder";
}

/** One row of the volumes card: a named volume, or the unnamed volume a service has at one path (one row for all its containers). */
function volumeRows(volumes: StackItemConfig["volumes"]) {
	const rows = new Map<string, StackItemConfig["volumes"]>();
	for (const v of volumes) {
		const key = v.mount ? `${v.mount.service}\0${v.mount.path}` : v.name;
		rows.set(key, [...(rows.get(key) ?? []), v]);
	}
	return [...rows].map(([key, group]) => {
		const mount = group.find((v) => v.mount)?.mount;
		const nfs = group.some((v) => v.nfs);
		const gone = group.every((v) => v.gone);
		return {
			key,
			title: mount ? unnamedVolumeLabel(mount.service, mount.path) : key,
			names: new Set(group.map((v) => v.name)),
			enabled: group.some((v) => v.enabled),
			nfs,
			gone,
			note: nfs
				? "On the NAS already"
				: !mount
					? "Docker volume"
					: gone
						? "Unnamed volume. The app has none at this path now, so it is not backed up. Switch it off, or deploy the app so that it has one there again."
						: group.length > 1
							? `Unnamed volumes, one for each of ${group.length} containers`
							: "Unnamed volume",
		};
	});
}

/** What a stack's backup holds: its volumes, the bind mounts outside its folder, the project folder and "stop during backup". */
export function StackIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const change = useConfigChange(item.id);
	if (config.isLoadingError)
		return (
			<LoadError
				title="Could not load what is backed up"
				error={config.error}
				onRetry={() => void config.refetch()}
			/>
		);
	if (config.data?.kind !== "stack") return <Skeleton kind="rows" lines={2} />;
	const c: StackItemConfig & { kind: "stack" } = config.data;
	const set = (next: Partial<StackItemConfig>) =>
		change.mutate({ ...c, ...next });
	const rows = volumeRows(c.volumes);
	const on = rows.filter((r) => r.enabled && !r.nfs && !r.gone).length;
	const eligible = rows.filter((r) => !r.nfs).length;
	return (
		<div className="bk-inc">
			<Card
				title="Volumes"
				subtitle={
					eligible > 0
						? `${on} of ${eligible} are backed up.`
						: "This stack keeps nothing in volumes."
				}
			>
				{c.volumes.length === 0 ? (
					<p className="bk-p dim">
						{c.bindMounts.length > 0
							? "This stack keeps its data in bind mounts (below)."
							: "This stack keeps nothing in volumes."}
					</p>
				) : (
					<div className="lst bk-sws">
						{rows.map((row) => (
							<div className="bk-ir" key={row.key}>
								<span className="r-main">
									<b className="mono">{row.title}</b>
									<i>{row.note}</i>
								</span>
								<Switch
									aria-label={`Back up volume ${row.title}`}
									checked={row.enabled && !row.nfs}
									disabled={row.nfs || change.isPending}
									onChange={(event) =>
										set({
											volumes: c.volumes.map((v) =>
												row.names.has(v.name)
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
					subtitle={`Host folders and files that the containers use directly. Switched on, they are in the same backup as the volumes, copied while the stack is stopped or not as set below. A drive or another file system mounted inside a folder is not part of its backup. ${c.bindMounts.filter((m) => m.enabled && !m.problem).length} of ${c.bindMounts.length} are backed up${c.bindMounts.some((m) => m.enabled && m.problem) ? ` (${c.bindMounts.filter((m) => m.enabled && m.problem).length} switched on but cannot be read now)` : ""}.`}
				>
					<div className="lst bk-sws" data-testid="bk-binds">
						{c.bindMounts.map((mount) => (
							<div className="bk-ir" key={mount.source}>
								<span className="r-main">
									<b className="mono">{mount.source}</b>
									<i>{bindNote(mount)}</i>
								</span>
								<Switch
									aria-label={`Back up bind mount ${mount.source}`}
									checked={mount.enabled}
									// a switch that is on stays clickable when the folder went bad: it can always be turned off
									disabled={
										(Boolean(mount.problem) && !mount.enabled) ||
										change.isPending
									}
									onChange={(event) =>
										set({
											bindMounts: c.bindMounts.map((b) =>
												b.source === mount.source
													? { ...b, enabled: event.target.checked }
													: b,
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
					<Switch
						label="Project folder"
						desc="The compose file, .env and the files next to them."
						checked={c.projectDir}
						disabled={change.isPending}
						onChange={(event) => set({ projectDir: event.target.checked })}
					/>
					<Switch
						label="Stop the stack during its backup"
						desc="Stops it for the copy and starts it again, so files are copied cleanly. The stack is down while the copy runs."
						checked={c.stopDuringBackup}
						disabled={change.isPending}
						onChange={(event) =>
							set({ stopDuringBackup: event.target.checked })
						}
					/>
				</div>
			</Card>
		</div>
	);
}
