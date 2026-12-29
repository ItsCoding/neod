import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { Tabs } from "@/components/ui/tabs";
import { useFeatureIds } from "@/features/machines/detail/queries";
import { NasPanel } from "@/features/machines/library/NasPanel";
import { UploadPanel } from "@/features/machines/library/UploadPanel";
import { UrlPanel } from "@/features/machines/library/UrlPanel";
import { isoListKey } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";

type Source = "upload" | "url" | "nas";

/**
 * "Add image". Upload is always there; "From URL" and "NAS" come with their features (`machines.iso-url`,
 * `machines.iso-nas`) and are not rendered without them. With only one source there are no tabs.
 */
export function AddImageDialog({
	onClose,
	onAdded,
}: {
	onClose: () => void;
	/** A file is in the library, under this name. */
	onAdded?: (name: string) => void;
}) {
	const queryClient = useQueryClient();
	const features = useFeatureIds().data ?? [];
	const [source, setSource] = useState<Source>("upload");
	const boxes = useMachineBoxes();
	const [picked, setBox] = useState("local");
	// only a box that answers takes a file
	const takers = boxes.boxes.filter(
		(b) => b.id === "local" || b.link === "online",
	);
	const box =
		picked !== "local" && takers.some((b) => b.id === picked)
			? picked
			: undefined;
	const done = useCallback(
		(name?: string) => {
			void queryClient.invalidateQueries({ queryKey: isoListKey });
			onClose();
			if (name) onAdded?.(name);
		},
		[onClose, onAdded, queryClient],
	);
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
			subtitle="Add an installer or a disk image to the library."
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
				{boxes.multi && shown !== "nas" ? (
					<Field label="Add to" htmlFor="add-image-box">
						<Select
							id="add-image-box"
							value={box ?? "local"}
							onChange={(event) => setBox(event.target.value)}
							options={takers.map((b) => ({ value: b.id, label: b.name }))}
						/>
					</Field>
				) : null}
				{boxes.multi && shown === "nas" ? (
					<p className="dim t12">
						An image on the NAS is copied to another box when a machine there
						needs it.
					</p>
				) : null}
				{shown === "upload" ? <UploadPanel box={box} onDone={done} /> : null}
				{shown === "url" ? <UrlPanel box={box} onDone={done} /> : null}
				{shown === "nas" ? <NasPanel onDone={() => done()} /> : null}
			</div>
		</Dialog>
	);
}
