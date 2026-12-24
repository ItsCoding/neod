import type { DropRoomView, RoomDirect, RoomItem } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { timeAgo } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { DirectPanel, useDirectEngine } from "./DirectPanel";
import { type Dropped, DropZone, sourcesOf, usePasteToDrop } from "./DropZone";
import type { DirectEngine } from "./direct";
import { Transfers } from "./HistoryList";
import { ROOMS_KEY, refreshHistory, useItemActions } from "./queries";
import { useRoomFeed } from "./room-feed";
import { useTransfers } from "./transfers";
import { resumeDropUpload, uploadToDrop } from "./upload-client";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const KIND_ICON: Record<RoomItem["kind"], IconName> = {
	file: "file-text",
	folder: "folder",
	text: "clipboard",
	image: "camera",
};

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

function FeedItem({ item }: { item: RoomItem }) {
	const toast = useToast();
	const { keep } = useItemActions();
	const expiry = roomExpiryText(item);
	const href = `/api/drop/item/${encodeURIComponent(item.id)}/${item.kind === "folder" ? "zip" : "content"}`;
	const detail = [
		item.by === "owner" ? "You" : item.label,
		timeAgo(item.createdAt),
		item.kind === "text" ? null : formatBytes(item.size),
		item.kind === "folder" && item.fileCount !== undefined
			? `${item.fileCount} ${item.fileCount === 1 ? "file" : "files"}`
			: null,
	].filter(Boolean);
	return (
		<li className="drp-item" data-kind={item.kind} data-by={item.by}>
			<span className="drp-item-ic">
				<Icon name={KIND_ICON[item.kind]} />
			</span>
			<div className="drp-item-main">
				<div className="drp-item-name">
					<b>{item.name}</b>
					{expiry ? (
						<Badge kind="warn" sq>
							{expiry}
						</Badge>
					) : null}
				</div>
				{item.kind === "text" && item.text !== undefined ? (
					<p className="drp-item-text">{item.text.slice(0, 300)}</p>
				) : null}
				<div className="drp-item-meta muted">{detail.join(" · ")}</div>
			</div>
			<div className="drp-item-acts">
				{item.kind === "text" ? (
					<Button
						size="sm"
						icon="copy"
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
				{item.by === "guest" && !item.kept ? (
					<Button
						size="sm"
						icon="check"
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

function DirectEntry({ entry }: { entry: RoomDirect }) {
	return (
		<li className="drp-item drp-item-direct" data-kind="direct">
			<span className="drp-item-ic">
				<Icon name="send" />
			</span>
			<div className="drp-item-main">
				<div className="drp-item-name">
					<b>{entry.name}</b>
					<Badge kind="neutral" sq>
						Sent directly
					</Badge>
				</div>
				<div className="drp-item-meta muted">
					{entry.from} to {entry.to} · {formatBytes(entry.size)} ·{" "}
					{timeAgo(entry.at)} · not stored on neod
				</div>
			</div>
		</li>
	);
}

/**
 * One room, live: who is here, everything that was sent in it (guests' and yours), a place to send things as the owner, "Keep" on
 * what guests sent, and "Close room". The owner is in the room, and shown to guests as present, while this is open.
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
	const engineRef = useRef<DirectEngine | null>(null);
	const feed = useRoomFeed(room.id, (from, data) =>
		engineRef.current?.handleSignal(from, data),
	);
	const { start } = useTransfers();
	const [confirming, setConfirming] = useState(false);

	const post = useMutation({
		mutationFn: (text: string) =>
			trpcClient.drop.rooms.post.mutate({ roomId: room.id, text }),
		onSettled: () => refreshHistory(queryClient),
	});
	const close = useMutation({
		mutationFn: () => trpcClient.drop.rooms.close.mutate({ id: room.id }),
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: ROOMS_KEY });
		},
	});

	const closed = feed.status === "closed" || room.state !== "open";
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
		room.directAllowed && !closed,
		(id) => feed.members.find((m) => m.id === id)?.label ?? "Someone",
		(file) => upload({ files: [file], folders: [] }),
	);
	engineRef.current = engine;
	usePasteToDrop({
		onText: (text) => {
			if (!closed) void sendText(text);
		},
		onFiles: (files) => {
			if (!closed) upload({ files, folders: [] }, true);
		},
	});

	const entries = [
		...feed.items.map((item) => ({
			at: item.createdAt,
			id: item.id,
			node: <FeedItem key={item.id} item={item} />,
		})),
		...feed.directs.map((entry) => ({
			at: entry.at,
			id: entry.id,
			node: <DirectEntry key={entry.id} entry={entry} />,
		})),
	].sort((a, b) => a.at - b.at);
	const guests = feed.members.filter((m) => m.id !== "owner");

	return (
		<>
			<div className="drp-room-head">
				<Button size="sm" variant="ghost" icon="arrow-left" onClick={onBack}>
					All rooms
				</Button>
				<div className="drp-room-title">
					<b>{room.title}</b>
					<Badge kind={closed ? "neutral" : "success"} sq>
						{closed ? "Closed" : "Open"}
					</Badge>
				</div>
				{closed ? null : (
					<Button
						size="sm"
						variant="danger"
						onClick={() => setConfirming(true)}
						loading={close.isPending}
					>
						Close room…
					</Button>
				)}
			</div>
			{feed.status === "lost" ? (
				<Banner kind="warn" title="Connection to the room lost">
					Trying again. What is sent while you are away shows up when it is
					back.
				</Banner>
			) : null}
			{closed ? (
				<Banner kind="info" title="This room is closed">
					Guests are out. What they sent is removed within the hour unless you
					keep it (History).
				</Banner>
			) : null}
			<section className="drp-room-here" aria-label="Who is here">
				<span className="muted">Here now:</span>
				{guests.length === 0 ? (
					<span className="muted">no guests</span>
				) : (
					<ul className="drp-room-members">
						{guests.map((m) => (
							<li key={m.id}>
								<Badge kind="neutral" sq>
									{m.label}
								</Badge>
							</li>
						))}
					</ul>
				)}
			</section>
			{closed ? null : (
				<DropZone
					onDropped={(dropped) => upload(dropped)}
					onError={(message) =>
						toast(message, { kind: "error", duration: 10_000 })
					}
					onText={sendText}
					busy={post.isPending}
				/>
			)}
			{engine ? <DirectPanel engine={engine} members={feed.members} /> : null}
			<Transfers />
			{feed.status === "connecting" ? (
				<Skeleton kind="rows" lines={2} />
			) : entries.length === 0 ? (
				<Empty
					icon="send"
					title="Nothing sent yet"
					text="What you and your guests send here shows up for everyone, as it happens."
				/>
			) : (
				<ul className="drp-list" aria-label="Sent in this room">
					{entries.map((e) => e.node)}
				</ul>
			)}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Close ${room.title}?`}
				message="Guests are sent out at once and the link stops working. What guests sent that you have not kept is removed within the hour; keep what you want first. What you sent stays in your history. This cannot be undone."
				confirmLabel="Close room"
				danger
				onConfirm={() => close.mutateAsync()}
			/>
		</>
	);
}
