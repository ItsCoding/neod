import type { DropRoomView, RoomDirect, RoomItem } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { timeAgo } from "@/features/settings/format";
import { formatBytes, formatWeekdayDate } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { ChangeDialog } from "./ChangeDialog";
import { useCopyLink } from "./copy-link";
import { DirectPanel, useDirectEngine } from "./DirectPanel";
import { type Dropped, DropZone, sourcesOf, usePasteToDrop } from "./DropZone";
import type { DirectEngine } from "./direct";
import { type Entry, iconFor } from "./entry-model";
import { refreshHistory, useItemActions } from "./queries";
import { useRoomFeed } from "./room-feed";
import { TakeBack } from "./TakeBack";
import { Transfers } from "./TransferList";
import { useTransfers } from "./transfers";
import { resumeDropUpload, uploadToDrop } from "./upload-client";
import "./drop.css";

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** "Goes in 5 days" for a guest item that was not kept; null for the owner's items and kept ones. */
export function roomExpiryText(
	item: RoomItem,
	now = Date.now(),
): string | null {
	if (item.kept || item.expiresAt === null) return null;
	const left = item.expiresAt - now;
	if (left <= 0) return "Goes soon";
	if (left < DAY) {
		const hours = Math.max(1, Math.ceil(left / HOUR));
		return `Goes in ${hours} ${hours === 1 ? "hour" : "hours"}`;
	}
	const days = Math.ceil(left / DAY);
	return `Goes in ${days} ${days === 1 ? "day" : "days"}`;
}

/** Who else is in the room, for the line under its name. */
export function whoIsHere(names: readonly string[]): string {
	const [first, second] = names;
	if (first === undefined) return "Nobody else is here";
	if (second === undefined) return `${first} is here`;
	if (names.length === 2) return `${first} and ${second} are here`;
	return `${first}, ${second} and ${names.length - 2} more are here`;
}

/** True from the moment `at` has passed, while the page is open: nothing tells it when a room runs out. */
function useHasPassed(at: number): boolean {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (now >= at) return;
		const timer = setTimeout(
			() => setNow(Date.now()),
			Math.min(at - now, HOUR),
		);
		return () => clearTimeout(timer);
	}, [at, now]);
	return now >= at;
}

function FeedItem({ item, mayKeep }: { item: RoomItem; mayKeep: boolean }) {
	const toast = useToast();
	const { keep } = useItemActions();
	const expiry = roomExpiryText(item);
	const href = `/api/drop/item/${encodeURIComponent(item.id)}/${item.kind === "folder" ? "zip" : "content"}`;
	const detail = [
		`${item.by === "owner" ? "You" : item.label}, ${timeAgo(item.createdAt)}`,
		item.kind === "text" ? null : formatBytes(item.size),
		item.kind === "folder" && item.fileCount !== undefined
			? `${item.fileCount} ${item.fileCount === 1 ? "file" : "files"}`
			: null,
	].filter(Boolean);
	return (
		<li className="dr-row is-feed" data-kind={item.kind} data-by={item.by}>
			<span className="drp-item-ic">
				<Icon name={iconFor(item.kind, item.name)} />
			</span>
			<div className="dr-main">
				<b title={item.name}>{item.name}</b>
				<span className="dr-meta">
					{detail.join(" · ")}
					{expiry ? <span className="dr-soon"> · {expiry}</span> : null}
				</span>
				{/* a short text is its own name: it is not written twice */}
				{item.kind === "text" &&
				item.text !== undefined &&
				item.text.trim() !== item.name ? (
					<p className="drp-item-text">{item.text.slice(0, 300)}</p>
				) : null}
			</div>
			<div className="dr-acts">
				{item.kind === "text" ? (
					<Button
						size="sm"
						icon="copy"
						aria-label={`Copy ${item.name}`}
						onClick={() => {
							void copyText(item.text ?? "").then(() =>
								toast("Copied", { kind: "success", duration: 1500 }),
							);
						}}
					>
						Copy
					</Button>
				) : (
					<Button size="sm" icon="download" asChild>
						<a href={href} download aria-label={`Download ${item.name}`}>
							Download
						</a>
					</Button>
				)}
				{mayKeep && item.by === "guest" && !item.kept ? (
					<Button
						size="sm"
						icon="check"
						aria-label={`Keep ${item.name}`}
						loading={keep.isPending}
						onClick={() => keep.mutate(item.id)}
					>
						Keep
					</Button>
				) : null}
			</div>
		</li>
	);
}

function DirectRow({ entry }: { entry: RoomDirect }) {
	return (
		<li className="dr-row is-feed drp-item-direct" data-kind="direct">
			<span className="drp-item-ic">
				<Icon name="send" />
			</span>
			<div className="dr-main">
				<b title={entry.name}>{entry.name}</b>
				<span className="dr-meta">
					Sent directly · {entry.from} to {entry.to} · {formatBytes(entry.size)}{" "}
					· {timeAgo(entry.at)} · not stored on neod
				</span>
			</div>
		</li>
	);
}

/**
 * One room, live: its name, who is here, everything that was sent in it (guests' and yours) and a place to send things as
 * the owner. Its head copies the link, changes the room and closes it. The owner is in the room, and shown to guests as
 * present, while this is open.
 */
export function RoomView({
	room,
	onBack,
}: {
	room: DropRoomView;
	onBack: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const viewOnly = useViewLevel("drop");
	const host = useAppHost();
	const phone = host?.kind === "phone";
	const engineRef = useRef<DirectEngine | null>(null);
	const feed = useRoomFeed(room.id, (from, data) =>
		engineRef.current?.handleSignal(from, data),
	);
	const { start } = useTransfers();
	const copyLink = useCopyLink();
	const [changing, setChanging] = useState(false);
	const [closing, setClosing] = useState(false);
	useScreen(
		host
			? {
					title: host.kind === "window" ? "Drop" : room.title,
					...(phone ? { back: { label: "Drop", onBack } } : {}),
				}
			: null,
	);

	const post = useMutation({
		mutationFn: (text: string) =>
			trpcClient.drop.rooms.post.mutate({ roomId: room.id, text }),
		onSettled: () => refreshHistory(queryClient),
	});

	const ranOut = useHasPassed(room.expiresAt);
	const expired = room.state === "expired" || (room.state === "open" && ranOut);
	const closed = expired || feed.status === "closed" || room.state !== "open";
	const sendText = (text: string) =>
		post.mutateAsync(text).then(
			() => toast("Sent to the room", { kind: "success", duration: 1500 }),
			(error: unknown) => {
				toast("Could not send the text", {
					kind: "error",
					sub: error instanceof Error ? error.message : undefined,
				});
				return false;
			},
		);
	const upload = (dropped: Dropped, pasted = false) => {
		for (const source of sourcesOf(dropped, pasted)) {
			void start(
				source,
				(s, options) => uploadToDrop(s, { ...options, roomId: room.id }),
				(id, s, options) =>
					resumeDropUpload(id, s, { ...options, roomId: room.id }),
			);
		}
	};
	const engine = useDirectEngine(
		room.id,
		room.directAllowed && !closed && !viewOnly,
		(id) => feed.members.find((m) => m.id === id)?.label ?? "Someone",
		(file) => upload({ files: [file], folders: [] }),
	);
	engineRef.current = engine;
	usePasteToDrop({
		onText: (text) => {
			if (!closed && !viewOnly) void sendText(text);
		},
		onFiles: (files) => {
			if (!closed && !viewOnly) upload({ files, folders: [] }, true);
		},
	});

	const entries = [
		...feed.items.map((item) => ({
			at: item.createdAt,
			id: item.id,
			node: <FeedItem key={item.id} item={item} mayKeep={!viewOnly} />,
		})),
		...feed.directs.map((entry) => ({
			at: entry.at,
			id: entry.id,
			node: <DirectRow key={entry.id} entry={entry} />,
		})),
	].sort((a, b) => b.at - a.at);
	const guests = feed.members
		.filter((m) => m.id !== "owner")
		.map((m) => m.label);

	const line = (
		<>
			{closed
				? expired
					? "Expired"
					: "Closed"
				: `Open until ${formatWeekdayDate(room.expiresAt)}`}
			{closed ? null : (
				<>
					{" · "}
					<span
						aria-label="Who is here"
						role="status"
						title={guests.join(", ")}
					>
						{whoIsHere(guests)}
					</span>
				</>
			)}
		</>
	);
	const actions =
		closed || viewOnly ? null : (
			<>
				<Button
					size="sm"
					icon="copy"
					loading={copyLink.asking(room.id)}
					onClick={() => void copyLink.copy("room", room.id, room.title)}
				>
					Copy link
				</Button>
				<Button size="sm" icon="edit" onClick={() => setChanging(true)}>
					Change
				</Button>
				<Button size="sm" variant="danger" onClick={() => setClosing(true)}>
					Close room
				</Button>
			</>
		);
	const back = (
		<button type="button" className="ph-back btn btn-link" onClick={onBack}>
			<Icon name="arrow-left" size="sm" />
			Drop
		</button>
	);
	const entry: Extract<Entry, { kind: "room" }> = {
		kind: "room",
		id: room.id,
		createdAt: room.createdAt,
		room,
	};

	return (
		<div className="drp" data-section="room">
			<div className="drp-body">
				{phone ? (
					<div className="dr-room-head">
						<p className="dr-meta">{line}</p>
						{actions ? <div className="dr-room-acts">{actions}</div> : null}
					</div>
				) : (
					<header className="ph">
						<div className="ph-main">
							{back}
							<h1 className="ph-title">{room.title}</h1>
							<p className="ph-sub">{line}</p>
						</div>
						{actions ? (
							<div className="ph-actions dr-room-acts">{actions}</div>
						) : null}
					</header>
				)}
				{feed.status === "lost" ? (
					<Banner kind="warn" title="Connection to the room lost">
						Trying again. What is sent while you are away shows up when it is
						back.
					</Banner>
				) : null}
				{closed ? (
					<Banner
						kind="info"
						title={expired ? "This room has expired" : "This room is closed"}
					>
						Guests are out. What they sent stays in your list for 7 days unless
						you keep it.
					</Banner>
				) : null}
				{feed.status === "connecting" ? (
					<Skeleton kind="rows" lines={2} />
				) : entries.length === 0 ? (
					<Empty
						icon="send"
						title="Nothing sent yet"
						text="What you and your guests send here shows up for everyone, as it happens."
					/>
				) : (
					<ul className="dr-list" aria-label="Sent in this room">
						{entries.map((e) => e.node)}
					</ul>
				)}
				<Transfers />
				{closed || viewOnly ? null : (
					<DropZone
						room
						onDropped={(dropped) => upload(dropped)}
						onError={(message) =>
							toast(message, { kind: "error", duration: 10_000 })
						}
						onText={sendText}
						busy={post.isPending}
					/>
				)}
				{engine ? <DirectPanel engine={engine} members={feed.members} /> : null}
				{changing ? (
					<ChangeDialog target={entry} onClose={() => setChanging(false)} />
				) : null}
				{closing ? (
					<TakeBack entry={entry} onClose={() => setClosing(false)} />
				) : null}
			</div>
		</div>
	);
}
