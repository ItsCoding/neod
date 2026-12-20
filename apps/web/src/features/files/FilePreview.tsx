import {
	type FilePreviewKind,
	fileExtension,
	previewKindOf,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ReadmeText } from "@/features/store/Readme";
import type { FilesApi } from "./client";
import { baseName, previewUrl } from "./paths";
import "@/features/store/store.css";

interface BodyProps {
	path: string;
	kind: FilePreviewKind | null;
	api: FilesApi;
	onDownload: (path: string) => void;
}

function CannotShow({
	title,
	path,
	onDownload,
}: {
	title: string;
	path: string;
	onDownload: (path: string) => void;
}) {
	return (
		<Empty
			icon="alert-circle"
			title={title}
			actions={
				<Button icon="download" onClick={() => onDownload(path)}>
					Download
				</Button>
			}
		/>
	);
}

/** The file as text, rendered by the App Store's renderer: no HTML of it is drawn and no image is loaded. */
function MarkdownPreview({ path, api, onDownload }: BodyProps) {
	const text = useQuery({
		queryKey: ["files", "preview-text", api.where.session ?? "", path],
		queryFn: () => api.read(path),
		retry: false,
		// Read again on the next look: the file may have been edited meanwhile.
		gcTime: 0,
		refetchOnWindowFocus: false,
	});
	if (text.isPending) return <Skeleton lines={7} />;
	if (text.data?.kind !== "text")
		return (
			<CannotShow
				title="This file cannot be shown."
				path={path}
				onDownload={onDownload}
			/>
		);
	return <ReadmeText markdown={text.data.content} base={null} />;
}

/**
 * A video or audio player. A player that is taken off the page goes on loading until it is told to let go, and its
 * stream holds a helper on the server.
 */
function Player({
	as: Tag,
	src,
	onError,
}: {
	as: "video" | "audio";
	src: string;
	onError: () => void;
}) {
	const player = useRef<HTMLVideoElement & HTMLAudioElement>(null);
	useEffect(() => {
		const element = player.current;
		if (!element) return;
		// Effects run twice in a development build: the second run finds the address taken away.
		if (element.getAttribute("src") !== src) element.setAttribute("src", src);
		return () => {
			element.removeAttribute("src");
			element.load();
		};
	}, [src]);
	return (
		<Tag
			ref={player}
			src={src}
			controls
			preload="metadata"
			onError={onError}
			{...(Tag === "video" ? { playsInline: true } : {})}
		/>
	);
}

/** One file. Keyed by path, so that a failure does not stay for the next one. */
function PreviewBody(props: BodyProps) {
	const { path, kind, api, onDownload } = props;
	const [failed, setFailed] = useState(false);
	if (kind === "markdown") return <MarkdownPreview {...props} />;
	const src = previewUrl(path, api.where);
	const fail = () => setFailed(true);
	if (!failed && kind === "image")
		return <img src={src} alt={baseName(path)} onError={fail} />;
	if (!failed && (kind === "video" || kind === "audio"))
		return <Player as={kind} src={src} onError={fail} />;
	return (
		<CannotShow
			title="This browser cannot show this file."
			path={path}
			onDownload={onDownload}
		/>
	);
}

/**
 * The preview of an image, a video, audio or Markdown, with Previous and Next through `siblings` (the previewable files of
 * the folder, as full paths).
 */
export function FilePreview({
	path,
	siblings,
	api,
	onNavigate,
	onEdit,
	onDownload,
	onClose,
	readOnly = false,
}: {
	path: string;
	siblings: string[];
	api: FilesApi;
	/** The file may not be changed here: no Edit. */
	readOnly?: boolean;
	onNavigate(path: string): void;
	onEdit(path: string): void;
	onDownload(path: string): void;
	onClose(): void;
}) {
	const name = baseName(path);
	const kind = previewKindOf(name);
	// The two that are text: what is shown is not what is in the file.
	const editable =
		!readOnly && (kind === "markdown" || fileExtension(name) === "svg");
	const at = siblings.indexOf(path);
	const previous = at > 0 ? siblings[at - 1] : undefined;
	const next = at >= 0 ? siblings[at + 1] : undefined;
	const body = useRef<HTMLDivElement>(null);

	// A step that disables the button which had the focus would leave the arrow keys nowhere.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each step
	useEffect(() => {
		const active = document.activeElement;
		if (active === document.body || active?.matches(":disabled"))
			body.current?.focus();
	}, [path]);

	const step = (event: KeyboardEvent) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		// A player uses the arrows to seek.
		if ((event.target as Element).matches("video, audio")) return;
		const to =
			event.key === "ArrowLeft"
				? previous
				: event.key === "ArrowRight"
					? next
					: undefined;
		if (to === undefined) return;
		event.preventDefault();
		onNavigate(to);
	};

	return (
		// The dialog is drawn elsewhere (a portal), but its key presses still come by here.
		// biome-ignore lint/a11y/noStaticElementInteractions: only listens for keys of what is inside
		<div className="fb-preview-keys" onKeyDown={step}>
			<Dialog
				open
				onOpenChange={(open) => {
					if (!open) onClose();
				}}
				size="xl"
				title={name}
				{...(at >= 0 ? { subtitle: `${at + 1} of ${siblings.length}` } : {})}
				footer={
					<>
						<Button
							disabled={previous === undefined}
							onClick={() => previous && onNavigate(previous)}
						>
							Previous
						</Button>
						<Button
							disabled={next === undefined}
							onClick={() => next && onNavigate(next)}
						>
							Next
						</Button>
						{editable ? (
							<Button icon="edit" onClick={() => onEdit(path)}>
								Edit
							</Button>
						) : null}
						<Button icon="download" onClick={() => onDownload(path)}>
							Download
						</Button>
					</>
				}
			>
				<div ref={body} className="fb-preview" tabIndex={-1}>
					<PreviewBody
						key={path}
						path={path}
						kind={kind}
						api={api}
						onDownload={onDownload}
					/>
				</div>
			</Dialog>
		</div>
	);
}
