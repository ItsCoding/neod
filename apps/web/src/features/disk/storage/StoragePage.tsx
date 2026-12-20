import type { ComponentType } from "react";
import { useFeatures } from "@/lib/features";
import type { FeatureId } from "@/lib/trpc";
import { NasSharesSection } from "./NasSharesSection";
import { VmPoolReserveCard } from "./VmPoolReserveCard";

/** A block of the Storage sections of the Disk app that appears when its feature is on (R-B3 hook of the block-storage add-on). */
export type StorageSection = {
	id: string;
	feature: FeatureId;
	component: ComponentType;
};

export const VM_POOL_SECTION: StorageSection = {
	id: "vm-pool",
	feature: "machines",
	component: VmPoolReserveCard,
};
export const NFS_SECTION: StorageSection = {
	id: "nfs",
	feature: "settings.storage",
	component: NasSharesSection,
};

/** In order. NFS shares first; the block-storage add-on appends its own. */
export const STORAGE_SECTIONS: StorageSection[] = [
	VM_POOL_SECTION,
	NFS_SECTION,
];

/**
 * The sections of the old Settings > Storage whose feature is on, in the order of the list. The Disk app shows them one per
 * page (NAS shares, VM reserve); with no `sections` all of them come, as the old page showed them.
 */
export function StoragePage({
	sections = STORAGE_SECTIONS,
}: {
	sections?: StorageSection[];
}) {
	const features = useFeatures();
	return (
		<div className="dsk-sections">
			{sections
				.filter((section) => features?.includes(section.feature))
				.map(({ id, component: Section }) => (
					<Section key={id} />
				))}
		</div>
	);
}
