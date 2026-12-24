import type { DropDeviceView, DropItemView, DropRoomView } from "@neo/shared";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { Refreshing } from "@/components/ui/refreshing";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { UsageBar } from "@/components/ui/usage-bar";
import { formatBytes } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { errorText, timeAgo } from "../settings/format";
import { DropPage } from "./DropPage";
import { type Dropped, DropZone, sourcesOf, usePasteToDrop } from "./DropZone";
import {
	useDevices,
	useHistory,
	useItemActions,
	useMyDevice,
	useRooms,
	useUsage,
} from "./queries";
import { SendToMenu } from "./SendToMenu";
import { useTransfers } from "./transfers";
import { SEARCH_DEBOUNCE_MS, useDebounced } from "./use-debounced";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const KIND_ICON: Record<DropItemView["kind"], IconName> = {
	file: "file-text",
	folder: "folder",
	text: "clipboard",
	image: "camera",
};

/** Who put the item there, as the list says it. */
export function originText(
	item: DropItemView,
	devices: readonly DropDeviceView[],
	myDeviceId: string | undefined,
	rooms: readonly Pick<DropRoomView, "id" | "title">[] = [],
): string {
	// An item of a room says which room: its name, and for a guest the name the guest gave.
	const roomId = item.origin.roomId;
	if (roomId !== undefined) {
		const title = rooms.find((r) => r.id === roomId)?.title;
		const room = title ? `Room ${title}` : "A room";
		if (item.origin.by === "guest") {
			return item.origin.label ? `${room}, ${item.origin.label}` : room;
		}
		return `${room}, you`;
	}
	if (item.origin.by === "guest") {
		return item.origin.label ? `Guest ${item.origin.label}` : "A guest";
	}
	if (item.origin.label) return item.origin.label;
	const { deviceId } = item.origin;
	if (deviceId === myDeviceId) return "This device";
	return devices.find((d) => d.id === deviceId)?.name ?? "Another device";
}

/** "Expires in 5 days" for a guest item that was not kept; null for every other item. */
export function expiryText(
	item: DropItemView,
	now = Date.now(),
): string | null {
	if (item.kept || item.expiresAt === null) return null;
	const left = item.expiresAt - now;
	if (left <= 0) return "Expires soon";
	if (left < DAY) {
		const hours = Math.max(1, Math.ceil(left / HOUR));
		return `Expires in ${hours} ${hours === 1 ? "hour" : "hours"}`;
	}
	const days = Math.ceil(left / DAY);
	return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
}

function ItemRow({
	item,
	devices,
	myDeviceId,
	rooms,
}: {
	item: DropItemView;
	devices: readonly DropDeviceView[];
	myDeviceId: string | undefined;
	rooms: readonly DropRoomView[];
}) {
	const toast = useToast();
	const { keep, remove } = useItemActions();
	const [confirming, setConfirming] = useState(false);
	const expiry = expiryText(item);
	const href = `/api/drop/item/${encodeURIComponent(item.id)}/${item.kind === "folder" ? "zip" : "content"}`;
	const detail = [
		originText(item, devices, myDeviceId, rooms),
		timeAgo(item.createdAt),
		item.kind === "text" ? null : formatBytes(item.size),
		item.kind === "folder" && item.fileCount !== undefined
			? `${item.fileCount} ${item.fileCount === 1 ? "file" : "files"}`
			: null,
	].filter(Boolean);

	return (
		<li className="drp-item" data-kind={item.kind}>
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
				) : null}
				<Button size="sm" icon="download" asChild>
					<a href={href} download aria-label={`Download ${item.name}`}>
						Download
					</a>
				</Button>
				<SendToMenu item={item} />
				{item.origin.by === "guest" && !item.kept ? (
					<Button
						size="sm"
						icon="check"
						loading={keep.isPending}
						onClick={() => keep.mutate(item.id)}
					>
						Keep
					</Button>
				) : null}
				<Button
					size="sm"
					variant="ghost"
					iconOnly
					icon="trash"
					className="drp-item-del"
					aria-label={`Delete ${item.name}`}
					onClick={() => setConfirming(true)}
				/>
			</div>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Delete ${item.name}?`}
				message={`“${item.name}” ${item.kind === "folder" ? "and everything in it " : ""}will be deleted for good, from neod and from every device's history.`}
				confirmLabel={`Delete ${item.kind}`}
				danger
				onConfirm={() => remove.mutate(item.id)}
			/>
		</li>
	);
}

export function Transfers() {
	const { transfers, cancel, dismiss, retry } = useTransfers();
	if (transfers.length === 0) return null;
	return (
		<ul className="drp-transfers" aria-label="Uploads">
			{transfers.map((t) => (
				<li key={t.id} className="drp-transfer" data-state={t.state}>
					<div className="drp-transfer-head">
						<b>{t.name}</b>
						<span className="muted">
							{t.state === "error"
								? (t.error ?? "Failed")
								: t.state === "done"
									? "Done"
									: `${formatBytes(t.sent)} of ${formatBytes(t.total)}`}
						</span>
						{t.state === "error" && t.retryable ? (
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Try again ${t.name}`}
								onClick={() => void retry(t.id)}
							>
								Try again
							</Button>
						) : null}
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							icon="x"
							aria-label={
								t.state === "uploading"
									? `Cancel ${t.name}`
									: `Dismiss ${t.name}`
							}
							onClick={() =>
								t.state === "uploading" ? cancel(t.id) : dismiss(t.id)
							}
						/>
					</div>
					<Progress
						thin
						value={t.sent}
						max={Math.max(1, t.total)}
						kind={t.state === "error" ? "bad" : undefined}
						ariaLabel={`Upload of ${t.name}`}
					/>
				</li>
			))}
		</ul>
	);
}

function Footer() {
	const usage = useUsage();
	if (!usage.data) return null;
	const { usedBytes, quotaBytes, encryptionNote, unknownFolders } = usage.data;
	// The server words it "not encrypted (NAS share)" or "(state lock off)": jargon for the owner (P-84).
	const unencrypted =
		!usage.data.encrypted && /^not encrypted/i.test(encryptionNote ?? "");
	return (
		<footer className="drp-foot">
			<UsageBar
				size="thin"
				total={quotaBytes}
				segments={[
					{ label: "Used", value: usedBytes },
					{
						label: "Free",
						value: Math.max(0, quotaBytes - usedBytes),
						kind: "ghost",
					},
				]}
				format={formatBytes}
			/>
			<p className="drp-foot-note muted">
				{formatBytes(usedBytes)} of {formatBytes(quotaBytes)} used
				{unencrypted ? (
					<>
						{" · Files are stored unencrypted. "}
						<NavLink href="/drop/settings">Storage settings</NavLink>
					</>
				) : encryptionNote ? (
					` · ${encryptionNote}`
				) : null}
			</p>
			{unknownFolders > 0 ? (
				<p className="drp-foot-note muted">
					{unknownFolders === 1
						? "1 unknown folder in Drop's NAS folder, left alone"
						: `${unknownFolders} unknown folders in Drop's NAS folder, left alone`}
				</p>
			) : null}
		</footer>
	);
}

function History() {
	const toast = useToast();
	const [query, setQuery] = useState("");
	// The server is asked when typing pauses, and the list stays while the next answer is on its way (P-24).
	const searched = useDebounced(query, SEARCH_DEBOUNCE_MS).trim();
	const history = useHistory(searched);
	const devices = useDevices();
	const me = useMyDevice();
	// the names of the rooms that items came from (only asked when the list holds an item of a room)
	const rooms = useRooms();
	const { addText } = useItemActions();
	const { start } = useTransfers();

	const keepText = (text: string) =>
		addText.mutateAsync(text).then(
			() => toast("Text added", { kind: "success" }),
			(error: unknown) => {
				toast.error("Could not add the text", error);
				return false;
			},
		);
	const upload = (dropped: Dropped, pasted = false) => {
		for (const source of sourcesOf(dropped, pasted)) void start(source);
	};
	usePasteToDrop({
		onText: (text) => void keepText(text),
		onFiles: (files) => upload({ files, folders: [] }, true),
	});

	const items = history.data?.pages.flatMap((page) => page.items) ?? [];
	let body: React.ReactNode;
	if (history.isPending) body = <Skeleton kind="rows" lines={3} />;
	else if (history.isError)
		body = (
			<Banner
				kind="error"
				title="Could not load the history"
				action={
					<RetryButton
						loading={history.isFetching}
						onClick={() => void history.refetch()}
					/>
				}
			>
				{errorText(history.error)}
			</Banner>
		);
	else if (items.length === 0)
		body = (
			<Empty
				icon="inbox"
				title={searched ? "Nothing found" : "Nothing here yet"}
				text={
					searched
						? "No name or text matches the search."
						: "Drop a file here, paste text or a picture, or use the buttons above. It is on every device you sign in on."
				}
			/>
		);
	else
		body = (
			<ul className="drp-list">
				{items.map((item) => (
					<ItemRow
						key={item.id}
						item={item}
						devices={devices.data ?? []}
						myDeviceId={me.data?.id}
						rooms={rooms.data ?? []}
					/>
				))}
			</ul>
		);

	return (
		<>
			<DropZone
				onDropped={(dropped) => upload(dropped)}
				onError={(message) =>
					toast(message, { kind: "error", duration: 10_000 })
				}
				onText={keepText}
				busy={addText.isPending}
			/>
			<Transfers />
			<Input
				icon="search"
				type="search"
				aria-label="Search the history"
				placeholder="Search names and text"
				value={query}
				onChange={(event) => setQuery(event.target.value)}
			/>
			<Refreshing active={history.isPlaceholderData}>{body}</Refreshing>
			{history.hasNextPage ? (
				<Button
					loading={history.isFetchingNextPage}
					onClick={() => void history.fetchNextPage()}
				>
					Show older
				</Button>
			) : null}
			<Footer />
		</>
	);
}

export function HistoryPage() {
	return (
		<DropPage current="history">
			<History />
		</DropPage>
	);
}
