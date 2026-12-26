import {
	type FilePreviewKind,
	fileExtension,
	previewKindOf,
	VOLUME_FILES,
	type VolumeTextResult,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ComposeEditor } from "@/features/docker/stack/ComposeEditor";
import { errorText } from "@/features/settings/format";
import { ReadmeText } from "@/features/store/Readme";
import { formatBytes } from "@/lib/format";
import type { FilesApi } from "./client";
import { baseName, previewUrl, toEditorText } from "./paths";
import "@/features/docker/docker.css";
import "@/features/store/store.css";

/**
 * A place whose files have no address of their own (a Docker volume): the text is read by a call, and a picture or a
 * player gets a link that is asked for when the file is shown.
 */
export interface LinkedFiles {
	key: (...parts: string[]) => readonly unknown[];
	/** The text of a file; the signal stops the read when nobody waits for it any more. */
	text: (path: string, signal: AbortSignal) => Promise<VolumeTextResult>;
	/** A new address for the picture or player of a file; the signal stops the check behind it. */
	link: (path: string, signal: AbortSignal) => Promise<string>;
}

/** Where a preview takes a file from: the Files API of a place, or a place that hands out links. */
export type PreviewSource =
	Pick<FilesApi, "key" | "read" | "where"> | LinkedFiles;

/** How long the stepping must rest before a file that was stepped to is asked for: each asking starts a container. */
const STEP_REST_MS = 200;
const rest = (signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, STEP_REST_MS);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true },
		);
	});

interface BodyProps {
	path: string;
	kind: FilePreviewKind | null;
	api: PreviewSource;
	/** Reached by Previous, Next or an arrow key, not by the click that opened the dialog. */
	stepped: boolean;
	onDownload: (path: string) => void;
}

function CannotShow({
	title,
	text,
	retry,
	path,
	onDownload,
}: {
	title: string;
	text?: string;
	retry?: { label: string; run: () => void };
	path: string;
	onDownload: (path: string) => void;
}) {
	return (
		<Empty
			icon="alert-circle"
			title={title}
			text={text}
			actions={
				<>
					{retry ? (
						<Button icon="refresh" onClick={retry.run}>
							{retry.label}
						</Button>
					) : null}
					<Button icon="download" onClick={() => onDownload(path)}>
						Download
					</Button>
				</>
			}
		/>
	);
}

/**
 * The text of a file, read only. Markdown is rendered by the App Store's renderer: no HTML of it is drawn and no image is
 * loaded. Any other text (of a volume: elsewhere it opens in the editor) stands in the editor, which changes nothing here.
 */
function TextPreview({ path, kind, api, stepped, onDownload }: BodyProps) {
	const linked = "link" in api;
	const text = useQuery({
		queryKey: api.key("preview-text", path),
		// the signal is taken only where it stops a read: a volume's
		queryFn: (context): Promise<VolumeTextResult | { kind: string }> =>
			!("link" in api)
				? api.read(path)
				: stepped
					? rest(context.signal).then(() => api.text(path, context.signal))
					: api.text(path, context.signal),
		retry: false,
		// Read again on the next look: the file may have been edited meanwhile.
		gcTime: 0,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		// a browser that is offline gets an error at once, not a read that waits for the network
		...(linked ? { networkMode: "always" as const } : {}),
	});
	if (text.isPending || (linked && text.isFetching))
		return <Skeleton lines={7} />;
	const data = text.data as VolumeTextResult | undefined;
	if (text.isError || data?.kind !== "text")
		return (
			<CannotShow
				title="This file cannot be shown."
				text={
					!linked
						? undefined
						: text.isError
							? errorText(text.error)
							: data?.kind === "toolarge"
								? `It is ${formatBytes(data.size)}, more than is opened here.`
								: undefined
				}
				retry={
					linked
						? { label: "Try again", run: () => void text.refetch() }
						: undefined
				}
				path={path}
				onDownload={onDownload}
			/>
		);
	if (kind === "markdown")
		return <ReadmeText markdown={data.content} base={null} />;
	return (
		<ComposeEditor
			value={toEditorText(data.content)}
			onChange={() => {}}
			readOnly
			language="plain"
			label={`Contents of ${baseName(path)}`}
			height={400}
		/>
	);
}

/**
 * A picture. Taken off the page while it still loads, it is told to let go: on a volume its stream holds a container.
 */
function Picture({
	src,
	alt,
	onError,
}: {
	src: string;
	alt: string;
	onError: () => void;
}) {
	const image = useRef<HTMLImageElement>(null);
	useEffect(() => {
		const element = image.current;
		return () => {
			// gone from the page: a development build runs effects twice on a picture that stays, and it must not ask twice
			if (element && !element.isConnected) element.removeAttribute("src");
		};
	}, []);
	return <img ref={image} src={src} alt={alt} onError={onError} />;
}

/**
 * A video or audio player. A player that is taken off the page goes on loading until it is told to let go, and its
 * stream holds a helper on the server.
 */
function Player({
	as: Tag,
	src,
	startAt = 0,
	onError,
}: {
	as: "video" | "audio";
	src: string;
	/** Where it goes on, in seconds: a player that replaces one that stopped. */
	startAt?: number;
	/** `begun`: it had read what the file is before it failed. */
	onError: (begun: boolean, at: number) => void;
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
			onLoadedMetadata={(event) => {
				if (startAt > 0) event.currentTarget.currentTime = startAt;
			}}
			onError={(event) =>
				onError(
					event.currentTarget.readyState > 0,
					event.currentTarget.currentTime,
				)
			}
			{...(Tag === "video" ? { playsInline: true } : {})}
		/>
	);
}

/**
 * A picture or a player of a place that hands out links. A link can stop working: the file changed, its time is over, too
 * many files are being read, the place is away. A new one is asked for only when the person says so, and a player goes on
 * where it stood.
 */
function LinkedPreview({
	path,
	kind,
	api,
	stepped,
	onDownload,
}: {
	path: string;
	kind: "image" | "video" | "audio";
	api: LinkedFiles;
	stepped: boolean;
	onDownload: (path: string) => void;
}) {
	const queryClient = useQueryClient();
	const key = api.key("preview-link", path);
	const link = useQuery({
		queryKey: key,
		// A new link restarts the player, so a link once had is the answer for as long as it is shown: whatever reads the
		// page again gets the same one. Only "Open again" clears it.
		queryFn: async ({ signal }) => {
			const had = queryClient.getQueryData<{ url: string; at: number }>(key);
			if (had) return had;
			if (stepped) await rest(signal);
			return { url: await api.link(path, signal), at: Date.now() };
		},
		retry: false,
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		networkMode: "always",
	});
	const [broken, setBroken] = useState<{ begun: boolean; at: number } | null>(
		null,
	);
	const [startAt, setStartAt] = useState(0);
	const again = () => {
		setStartAt(broken?.begun ? broken.at : startAt);
		setBroken(null);
		void queryClient.resetQueries({ queryKey: key, exact: true });
	};
	if (link.isPending) return <Skeleton lines={7} />;
	if (link.isError && !link.data)
		return (
			<CannotShow
				title="This file cannot be shown."
				text={errorText(link.error)}
				retry={{ label: "Try again", run: again }}
				path={path}
				onDownload={onDownload}
			/>
		);
	if (broken) {
		const ranOut =
			kind !== "image" &&
			Date.now() - link.data.at >= VOLUME_FILES.VIEW_TICKET_MS;
		const stopped = broken.begun || ranOut;
		return (
			<CannotShow
				title={stopped ? "Playing stopped." : "This file could not be shown."}
				text={
					ranOut
						? "The link to this file has run out. Open it again to go on."
						: broken.begun
							? "The file may have changed or be gone, or the server could not go on reading it. Open it again to go on."
							: "This browser may not know its kind, or the server could not read it just now."
				}
				retry={{ label: stopped ? "Open again" : "Try again", run: again }}
				path={path}
				onDownload={onDownload}
			/>
		);
	}
	if (kind === "image")
		return (
			<Picture
				src={link.data.url}
				alt={baseName(path)}
				onError={() => setBroken({ begun: false, at: 0 })}
			/>
		);
	return (
		<Player
			as={kind}
			src={link.data.url}
			startAt={startAt}
			onError={(begun, at) => setBroken({ begun, at })}
		/>
	);
}

/** One file. Keyed by path, so that a failure does not stay for the next one. */
function PreviewBody(props: BodyProps) {
	const { path, kind, api, stepped, onDownload } = props;
	const [failed, setFailed] = useState(false);
	// without a kind of its own a file is only shown where there is no editor to open it in
	if (kind === "markdown" || (kind === null && "link" in api))
		return <TextPreview {...props} />;
	if ("link" in api) {
		if (kind === "image" || kind === "video" || kind === "audio")
			return (
				<LinkedPreview
					path={path}
					kind={kind}
					api={api}
					stepped={stepped}
					onDownload={onDownload}
				/>
			);
	} else {
		const src = previewUrl(path, api.where);
		const fail = () => setFailed(true);
		if (!failed && kind === "image")
			return <Picture src={src} alt={baseName(path)} onError={fail} />;
		if (!failed && (kind === "video" || kind === "audio"))
			return <Player as={kind} src={src} onError={fail} />;
	}
	return (
		<CannotShow
			title="This browser cannot show this file."
			path={path}
			onDownload={onDownload}
		/>
	);
}

/**
 * The preview of an image, a video, audio or Markdown (of a volume: of a text too), with Previous and Next through
 * `siblings` (the previewable files of the folder, as full paths; none: no Previous and Next).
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
	api: PreviewSource;
	/** The file may not be changed here: no Edit. */
	readOnly?: boolean;
	onNavigate(path: string): void;
	onEdit?(path: string): void;
	onDownload(path: string): void;
	onClose(): void;
}) {
	const name = baseName(path);
	const kind = previewKindOf(name);
	// The two that are text: what is shown is not what is in the file.
	const editable =
		!readOnly &&
		onEdit !== undefined &&
		(kind === "markdown" || fileExtension(name) === "svg");
	const at = siblings.indexOf(path);
	const previous = at > 0 ? siblings[at - 1] : undefined;
	const next = at >= 0 ? siblings[at + 1] : undefined;
	const body = useRef<HTMLDivElement>(null);
	const [stepped, setStepped] = useState(false);
	const go = (to: string) => {
		setStepped(true);
		onNavigate(to);
	};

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
		// A player uses the arrows to seek, a text to move in it.
		if ((event.target as Element).matches("video, audio, textarea")) return;
		const to =
			event.key === "ArrowLeft"
				? previous
				: event.key === "ArrowRight"
					? next
					: undefined;
		if (to === undefined) return;
		event.preventDefault();
		go(to);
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
						{siblings.length > 0 ? (
							<>
								<Button
									disabled={previous === undefined}
									onClick={() => previous && go(previous)}
								>
									Previous
								</Button>
								<Button
									disabled={next === undefined}
									onClick={() => next && go(next)}
								>
									Next
								</Button>
							</>
						) : null}
						{editable ? (
							<Button icon="edit" onClick={() => onEdit?.(path)}>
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
						stepped={stepped}
						onDownload={onDownload}
					/>
				</div>
			</Dialog>
		</div>
	);
}
