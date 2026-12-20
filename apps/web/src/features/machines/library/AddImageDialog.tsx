import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Tabs } from "@/components/ui/tabs";
import { useFeatureIds } from "@/features/machines/detail/queries";
import { NasPanel } from "@/features/machines/library/NasPanel";
import { UploadPanel } from "@/features/machines/library/UploadPanel";
import { UrlPanel } from "@/features/machines/library/UrlPanel";
import { isoListKey } from "@/features/machines/queries";

type Source = "upload" | "url" | "nas";

/**
 * "Add image". Upload is always there; "From URL" and "NAS" come with their features (`machines.iso-url`,
 * `machines.iso-nas`) and are not rendered without them. With only one source there are no tabs.
 */
export function AddImageDialog({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const features = useFeatureIds().data ?? [];
	const [source, setSource] = useState<Source>("upload");
	const done = useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: isoListKey });
		onClose();
	}, [onClose, queryClient]);
	const tabs = [
		{ id: "upload", label: "Upload" },
		...(features.includes("machines.iso-url")
			? [{ id: "url", label: "From URL" }]
			: []),
		...(features.includes("machines.iso-nas")
			? [{ id: "nas", label: "NAS" }]
			: []),
	];
	const shown = tabs.some((t) => t.id === source) ? source : "upload";
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Add image"
			subtitle="Add an installer or a disk image to the ISO library."
			icon="upload"
			size="md"
		>
			<div className="stack-16">
				{tabs.length > 1 ? (
					<Tabs
						items={tabs}
						value={shown}
						onValueChange={(id) => setSource(id as Source)}
						label="Where the image comes from"
					/>
				) : null}
				{shown === "upload" ? <UploadPanel onDone={done} /> : null}
				{shown === "url" ? <UrlPanel onDone={done} /> : null}
				{shown === "nas" ? <NasPanel onDone={done} /> : null}
			</div>
		</Dialog>
	);
}
