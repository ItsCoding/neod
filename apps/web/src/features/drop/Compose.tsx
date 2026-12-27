import type { DropItemView } from "@neo/shared";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import {
	type Dropped,
	DropZone,
	readDropped,
	sourcesOf,
	usePasteToDrop,
} from "./DropZone";
import {
	addItem,
	addUpload,
	leave,
	received,
	uploadsOf,
	useDraft,
	useDraftContext,
	useWaiting,
} from "./draft";
import type { Entry } from "./entry-model";
import { useItemActions } from "./queries";
import { ResultCard } from "./ResultCard";
import { doing, summaryOf, working } from "./summary";
import { useTransfers } from "./transfers";
import { UploadLinkDialog } from "./UploadLinkDialog";
import { resumeDropUpload, uploadToDrop } from "./upload-client";
import { WhoCard } from "./WhoCard";

/** The top of Drop's page: put something in, say who it is for, see what happened. */
export function Compose({
	items,
	entries,
	onOpenRoom,
}: {
	items: DropItemView[];
	entries: Entry[];
	onOpenRoom: (roomId: string) => void;
}) {
	const toast = useToast();
	const viewOnly = useViewLevel("drop");
	const draft = useDraft();
	const waiting = useWaiting();
	// what a replaced card's choice comes to is said from here
	useDraftContext();
	const { addText } = useItemActions();
	const { start, transfers } = useTransfers();
	const [receiving, setReceiving] = useState(false);
	const more = useRef<HTMLInputElement>(null);
	useEffect(() => leave, []);

	const refused = (message: string) =>
		toast(message, { kind: "error", duration: 10_000 });
	const upload = (dropped: Dropped, pasted = false) => {
		for (const source of sourcesOf(dropped, pasted)) {
			// where this network may only look, the server refuses it and nothing is asked
			void start(
				source,
				uploadToDrop,
				resumeDropUpload,
				viewOnly ? undefined : addUpload,
			);
		}
	};
	const keepText = (text: string) =>
		addText.mutateAsync(text).then(
			(item) => {
				if (viewOnly) toast("Text added", { kind: "success" });
				else addItem(item);
			},
			(error: unknown) => {
				toast.error("Could not add the text", error);
				return false;
			},
		);
	usePasteToDrop({
		onText: (text) => void keepText(text),
		onFiles: (files) => upload({ files, folders: [] }, true),
	});

	// a drop on a card adds to it, like one on the box
	const over = (event: DragEvent) => event.preventDefault();
	const drop = (event: DragEvent) => {
		event.preventDefault();
		void readDropped(event.dataTransfer).then(
			(dropped) => upload(dropped),
			(error: unknown) =>
				refused(
					error instanceof Error ? error.message : "That could not be read",
				),
		);
	};

	// "Share" on a row is asked in its own dialog: the card shows once something was chosen
	const card = draft && (!draft.shared || draft.choice || draft.result);

	return (
		<>
			{card ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: dropping is one way in; "Add more" is the other
				<div onDragOver={over} onDrop={drop}>
					{draft.result ? (
						<ResultCard
							key={draft.serial}
							draft={draft}
							items={items}
							entries={entries}
							onOpenRoom={onOpenRoom}
						/>
					) : (
						<WhoCard draft={draft} onAddMore={() => more.current?.click()} />
					)}
				</div>
			) : (
				<>
					<DropZone
						start
						onDropped={(dropped) => upload(dropped)}
						onError={refused}
						onText={keepText}
						busy={addText.isPending}
					/>
					{viewOnly ? null : (
						<p className="dr-under">
							<button
								type="button"
								className="btn btn-link"
								onClick={() => setReceiving(true)}
							>
								<Icon name="inbox" size="sm" />
								Let someone send me files
							</button>
						</p>
					)}
				</>
			)}
			{waiting.map((d) =>
				d.choice ? (
					<p key={d.serial} className="dr-under" role="status">
						{`${summaryOf(d, uploadsOf(d, transfers)).name}: ${
							d.busy ? working(d) : `${doing(d, d.choice)} when it is done.`
						}`}
					</p>
				) : null,
			)}
			<input
				ref={more}
				type="file"
				multiple
				hidden
				aria-label="Choose more files"
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					if (files.length > 0) upload({ files, folders: [] });
				}}
			/>
			{receiving ? (
				<UploadLinkDialog
					onClose={() => setReceiving(false)}
					onMade={(made) => {
						received(made.link.id, made.url);
						setReceiving(false);
					}}
				/>
			) : null}
		</>
	);
}
