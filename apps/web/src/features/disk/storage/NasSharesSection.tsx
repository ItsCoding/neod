import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { errorText } from "@/features/settings/format";
import { useFeatures } from "@/lib/features";
import { AddMountDialog } from "./AddMountDialog";
import { MountCard } from "./MountCard";
import { useLayout, useMounts } from "./queries";

/** The NFS shares: each one with its state, its role and name, and the dialog that adds another. */
export function NasSharesSection() {
	const features = useFeatures();
	const mounts = useMounts();
	const layout = useLayout();
	const [adding, setAdding] = useState(false);
	return (
		<section aria-label="NAS shares">
			<SectionHead
				title="NAS shares"
				desc="NFS exports that neod mounts for ISO images and machine backups. neod writes the mount units itself; nothing is added to /etc/fstab."
				actions={
					<Button
						size="sm"
						variant="primary"
						icon="plus"
						onClick={() => setAdding(true)}
					>
						Add share
					</Button>
				}
			/>
			{mounts.isPending ? (
				<Skeleton kind="rows" lines={1} />
			) : mounts.isError ? (
				<Banner kind="error" title="Could not load the shares">
					{errorText(mounts.error)}
				</Banner>
			) : mounts.data.length === 0 ? (
				<Empty
					icon="hard-drive"
					title="No NAS share yet"
					text="Add the NFS export of your NAS to keep ISO images and machine backups there."
					actions={
						<Button
							variant="primary"
							icon="plus"
							onClick={() => setAdding(true)}
						>
							Add share
						</Button>
					}
				/>
			) : (
				<div className="stack-16">
					{mounts.data.map((mount) => (
						<MountCard
							key={mount.spec.name}
							mount={mount}
							features={features}
							layout={layout.data}
						/>
					))}
				</div>
			)}
			{adding ? (
				<AddMountDialog features={features} onClose={() => setAdding(false)} />
			) : null}
		</section>
	);
}
