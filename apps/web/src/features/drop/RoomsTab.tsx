import type { DropRoomView } from "@neo/shared";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { EmptyLine, Skeleton } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText, timeAgo } from "@/features/settings/format";
import { formatBytes, formatDate } from "@/lib/format";
import { CreateRoomDialog } from "./CreateRoomDialog";
import { DropPage } from "./DropPage";
import { NoHostnameNote, noAddressReason } from "./link-options";
import { useDropSettings, useRooms } from "./queries";
import { RoomView } from "./RoomView";

function RoomRow({ room, onOpen }: { room: DropRoomView; onOpen: () => void }) {
	return (
		<li className="drp-token" data-state={room.state}>
			<div className="drp-token-main">
				<b>{room.title}</b>
				<span className="muted">
					Room{room.hasPassword ? ", with a password" : ""}
					{room.directAllowed ? ", direct transfers allowed" : ""}
				</span>
			</div>
			<span className="muted">
				{room.state === "closed"
					? "Closed"
					: room.state === "expired"
						? `Expired ${timeAgo(room.expiresAt)}`
						: `Open until ${formatDate(room.expiresAt)}`}
			</span>
			{room.state === "open" ? (
				<span className="muted">
					{room.present === 0
						? "No guests here"
						: `${room.present} ${room.present === 1 ? "guest" : "guests"} here`}
				</span>
			) : null}
			<div className="drp-link-cap">
				<Progress
					thin
					value={room.usedBytes}
					max={Math.max(1, room.capBytes)}
					ariaLabel={`Received in ${room.title}`}
					right={`${formatBytes(room.usedBytes)} of ${formatBytes(room.capBytes)}`}
				/>
			</div>
			{room.state === "open" ? (
				<Button size="sm" variant="primary" onClick={onOpen}>
					Open
				</Button>
			) : (
				<>
					<Badge kind="neutral" sq>
						{room.state === "closed" ? "Closed" : "Expired"}
					</Badge>
					<Button size="sm" onClick={onOpen}>
						View
					</Button>
				</>
			)}
		</li>
	);
}

/** The Rooms section: every room with who is in it, a button for a new one, and the live view of the one that is open. */
export function Rooms({
	creating,
	setCreating,
}: {
	creating: boolean;
	setCreating: (open: boolean) => void;
}) {
	const rooms = useRooms();
	const settings = useDropSettings();
	const [openId, setOpenId] = useState<string>();
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	const open = rooms.data?.find((r) => r.id === openId);
	return (
		<>
			{open ? (
				<RoomView room={open} onBack={() => setOpenId(undefined)} />
			) : (
				<>
					{noHostname ? <NoHostnameNote what="rooms" link /> : null}
					{rooms.isPending ? (
						<Skeleton kind="rows" lines={2} />
					) : rooms.isError ? (
						<Banner
							kind="error"
							title="Could not load the rooms"
							action={
								<RetryButton
									loading={rooms.isFetching}
									onClick={() => void rooms.refetch()}
								/>
							}
						>
							{errorText(rooms.error)}
						</Banner>
					) : rooms.data.length === 0 ? (
						<EmptyLine>
							No rooms yet. Make one, give guests the link, and everything sent
							in it is seen by all of you.
						</EmptyLine>
					) : (
						<ul className="drp-tokens">
							{rooms.data.map((room) => (
								<RoomRow
									key={room.id}
									room={room}
									onOpen={() => setOpenId(room.id)}
								/>
							))}
						</ul>
					)}
				</>
			)}
			{creating ? (
				<CreateRoomDialog onClose={() => setCreating(false)} />
			) : null}
		</>
	);
}

export function RoomsPage() {
	const [creating, setCreating] = useState(false);
	const settings = useDropSettings();
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	return (
		<DropPage
			current="rooms"
			actions={
				<Button
					size="sm"
					variant="primary"
					icon="plus"
					disabledReason={noHostname ? noAddressReason("rooms") : undefined}
					onClick={() => setCreating(true)}
				>
					New room
				</Button>
			}
		>
			<Rooms creating={creating} setCreating={setCreating} />
		</DropPage>
	);
}
