import type { BackupItemView, StackItemConfig } from "@neo/shared";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { useConfigChange, useItemConfig } from "../../queries";
import { LoadError } from "../../shell/parts";
import { DumpsSection } from "./DumpsSection";

const lower = (problem: string): string =>
	problem.replace(/^The folder /, "the folder ");

/** What the line of a bind mount says: what it is, or why it is not backed up (and what happens when it is switched on). */
export function bindNote(mount: {
	enabled: boolean;
	problem?: string | null | undefined;
	file?: boolean | undefined;
}): string {
	if (mount.problem && mount.enabled)
		return `Switched on, but not backed up: ${lower(mount.problem)}. The rest of the stack is still backed up, and each run says this part is missing. Switch it off, or bring the folder back.`;
	if (mount.problem) return `Not backed up: ${lower(mount.problem)}`;
	return mount.file ? "Host file" : "Host folder";
}

/** What a stack's backup holds: its volumes, the bind mounts outside its folder, the project folder and "stop during backup". */
export function StackIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const change = useConfigChange(item.id);
	if (config.isError)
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
	const on = c.volumes.filter((v) => v.enabled && !v.nfs).length;
	const eligible = c.volumes.filter((v) => !v.nfs).length;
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
						{c.volumes.map((volume) => (
							<div className="bk-ir" key={volume.name}>
								<span className="r-main">
									<b className="mono">{volume.name}</b>
									<i>{volume.nfs ? "On the NAS already" : "Docker volume"}</i>
								</span>
								<Switch
									aria-label={`Back up volume ${volume.name}`}
									checked={volume.enabled && !volume.nfs}
									disabled={volume.nfs || change.isPending}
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
