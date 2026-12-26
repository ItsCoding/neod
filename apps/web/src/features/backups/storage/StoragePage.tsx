import { Card } from "@/components/ui/card";
import { CodeBlock } from "@/components/ui/code-block";
import { Skeleton } from "@/components/ui/empty";
import { VmDestinationNote } from "@/features/backups/shared";
import { useDockerSettings } from "@/features/settings/backups/dockerQueries";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { useItems, useStorage } from "../queries";
import { BackupsFrame } from "../shell/BackupsFrame";
import { LoadError } from "../shell/parts";
import { HeaderBackups } from "./HeaderBackups";
import { RepositoryCard } from "./RepositoryCard";
import { restoreCommands } from "./restore-commands";
import { RetentionCard, SpaceCard } from "./SpaceAndRetention";
import { UnencryptedCopies } from "./UnencryptedCopies";

/** `/backups/storage`: the repository, the space on its share, what is kept, old plain copies and how to restore without neo. */
export function StoragePage() {
	const storage = useStorage();
	const items = useItems();
	const features = useFeatures();
	const manageable = Boolean(features?.includes("docker.backups"));
	const docker = useDockerSettings(manageable);
	const host = useHostInfo();
	let body: React.ReactNode;
	if (storage.isLoadingError) {
		body = (
			<LoadError
				title="Could not load the repository"
				error={storage.error}
				loading={storage.isFetching}
				onRetry={() => void storage.refetch()}
			/>
		);
	} else if (!storage.data) {
		body = <Skeleton kind="rows" lines={3} />;
	} else {
		const data = storage.data;
		const ready =
			data.repository.state !== "no-share" &&
			data.repository.state !== "missing";
		body = (
			<div className="bk-stor" data-testid="bk-storage">
				<RepositoryCard
					storage={data}
					settings={manageable ? docker.data : undefined}
					manageable={manageable}
				/>
				<VmDestinationNote />
				{ready ? <SpaceCard storage={data} /> : null}
				<RetentionCard storage={data} items={items.data ?? []} />
				{ready ? <UnencryptedCopies timeZone={host.data?.timeZone} /> : null}
				{ready ? <HeaderBackups timeZone={host.data?.timeZone} /> : null}
				<Card
					title="Restoring without neod"
					subtitle="You can restore without neod, for example after the host is lost. The host has no restic program; the commands run the restic image the installer pulled, as neod's user, and ask for the repository password. Every item (neod, a machine, a stack) is a restic tag."
				>
					<div className="stack-12">
						<CodeBlock
							lang="sh"
							title="On the host terminal"
							code={restoreCommands(docker.data?.repository.path ?? null)}
						/>
						<p className="bk-help">
							After losing the host, install neod again and run{" "}
							<span className="mono">sudo neo backups restore-self</span> to
							bring neod back from its own backup. The whole path is in{" "}
							<span className="mono">docs/backups-disaster-recovery.md</span> of
							the neod sources.
						</p>
					</div>
				</Card>
			</div>
		);
	}
	return <BackupsFrame current="storage">{body}</BackupsFrame>;
}
