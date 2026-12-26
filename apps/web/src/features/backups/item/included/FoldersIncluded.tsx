import {
	type BackupItemView,
	HostFolderExclude,
	type HostFoldersConfig,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { useConfigChange, useItemConfig } from "../../queries";
import { LoadError } from "../../shell/parts";
import { HostFolderPicker } from "./HostFolderPicker";

/** The folders of a "This host" item: the list, Add a folder…, and the patterns left out. */
export function FoldersIncluded({ item }: { item: BackupItemView }) {
	const config = useItemConfig(item.id);
	const change = useConfigChange(item.id);
	const [picking, setPicking] = useState(false);
	const [pattern, setPattern] = useState("");
	if (config.isLoadingError)
		return (
			<LoadError
				title="Could not load what is backed up"
				error={config.error}
				onRetry={() => void config.refetch()}
			/>
		);
	if (config.data?.kind !== "host-folders")
		return <Skeleton kind="rows" lines={2} />;
	const c: HostFoldersConfig & { kind: "host-folders" } = config.data;
	const set = (next: Partial<HostFoldersConfig>) =>
		change.mutate({ ...c, ...next });
	const patternOk = HostFolderExclude.safeParse(pattern.trim()).success;
	return (
		<div className="bk-inc">
			<Card
				title="Folders on this host"
				subtitle={`${c.paths.length} ${c.paths.length === 1 ? "folder is" : "folders are"} backed up.`}
				actions={
					<Button size="sm" icon="plus" onClick={() => setPicking(true)}>
						Add a folder…
					</Button>
				}
			>
				<div className="lst bk-sws">
					{c.paths.map((path) => (
						<div className="bk-ir" key={path}>
							<span className="r-main">
								<b className="mono">{path}</b>
								<i>Read-only: a backup never changes it</i>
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
				subtitle="Patterns for names and folders a backup skips, for example *.tmp or node_modules. neod's own folders and the mounts of shares and drives are always left out."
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
			{picking ? (
				<HostFolderPicker
					taken={c.paths}
					onClose={() => setPicking(false)}
					onPick={(path) => {
						setPicking(false);
						set({ paths: [...c.paths, path] });
					}}
				/>
			) : null}
		</div>
	);
}
