import type { DropRoomCreated } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { CopyField, Field, Input, Switch } from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { formatBytes, formatDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	checkChoices,
	initialChoices,
	type LinkChoices,
	LinkOptionsFields,
	NoHostnameNote,
	noAddressReason,
} from "./link-options";
import { QrCode } from "./QrCode";
import { ROOMS_KEY, useDropSettings } from "./queries";

const GB = 1_000_000_000;

export interface RoomForm {
	title: string;
	choices: LinkChoices;
	/** A size limit in GB, as typed. Empty: the default. */
	capGB: string;
	directAllowed: boolean;
}

/** The form as the input of `drop.rooms.create`, or what is wrong with it, field by field. */
export function checkRoom(form: RoomForm):
	| {
			ok: true;
			input: {
				title: string;
				expiresDays: number;
				password?: string;
				capBytes?: number;
				directAllowed: boolean;
			};
	  }
	| { ok: false; errors: { title?: string; options?: string; cap?: string } } {
	const errors: { title?: string; options?: string; cap?: string } = {};
	const title = form.title.trim();
	if (title === "") errors.title = "Say what the room is for, guests see it.";
	else if (title.length > 80)
		errors.title = "A title is at most 80 characters.";
	const checked = checkChoices(form.choices);
	if (!checked.ok) errors.options = checked.error.replace("A link", "A room");
	const capText = form.capGB.trim();
	const cap = capText === "" ? undefined : Number(capText);
	if (cap !== undefined && !(cap > 0 && Number.isFinite(cap))) {
		errors.cap = "A size limit is a number above 0.";
	}
	if (Object.keys(errors).length > 0 || !checked.ok) {
		return { ok: false, errors };
	}
	return {
		ok: true,
		input: {
			title,
			...checked.options,
			...(cap === undefined ? {} : { capBytes: Math.round(cap * GB) }),
			directAllowed: form.directAllowed,
		},
	};
}

/** The room as made: the address with Copy, and the same address as a QR code. Shown here and nowhere else (the token is not kept). */
function RoomCreatedPanel({ created }: { created: DropRoomCreated }) {
	return (
		<>
			<Banner kind="warn" title="Anyone with this link can open the room.">
				neod keeps only a fingerprint of the link. Copy it now; it is not shown
				again. You can close the room any time in Drop, Rooms.
			</Banner>
			<Field label="Link" className="mt16">
				<CopyField value={created.url} label="Room link" />
			</Field>
			<div className="drp-qr-wrap">
				<QrCode value={created.url} label="QR code of the room link" />
				<p className="muted">
					Scan it with a phone to open the room there.{" "}
					{created.room.hasPassword ? "With a password. " : "No password. "}
					Open until {formatDateTime(created.room.expiresAt)}. Guests can send
					up to {formatBytes(created.room.capBytes)} in all.
					{created.room.directAllowed
						? " Members can also send files straight to each other."
						: ""}
				</p>
			</div>
		</>
	);
}

/** Makes a room. The address is shown once, in this dialog's state only (never in the query cache). */
export function CreateRoomDialog({ onClose }: { onClose: () => void }) {
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [title, setTitle] = useState("");
	const [choices, setChoices] = useState(() => initialChoices(undefined));
	const [touched, setTouched] = useState(false);
	const [capGB, setCapGB] = useState("");
	const [directAllowed, setDirectAllowed] = useState(false);
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [created, setCreated] = useState<DropRoomCreated>();
	const shownChoices =
		touched || !settings.data ? choices : initialChoices(settings.data);
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	const checked = checkRoom({
		title,
		choices: shownChoices,
		capGB,
		directAllowed,
	});
	const errors = checked.ok ? {} : checked.errors;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (!checked.ok) return;
		setBusy(true);
		setError(undefined);
		try {
			const made = await retryAfterConfirm(() =>
				trpcClient.drop.rooms.create.mutate(checked.input),
			);
			setCreated(made);
			await queryClient.invalidateQueries({ queryKey: ROOMS_KEY });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={created ? "Room made" : "New room"}
			subtitle={
				created ? created.room.title : "You and your guests see what is sent"
			}
			icon="send"
			size="md"
			phone="sheet"
			footer={
				created ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button variant="ghost" onClick={onClose}>
							Cancel
						</Button>
						<Button
							variant="primary"
							type="submit"
							form="new-room"
							loading={busy}
							disabled={busy}
							disabledReason={noHostname ? noAddressReason("rooms") : undefined}
						>
							Make room
						</Button>
					</>
				)
			}
		>
			{created ? (
				<RoomCreatedPanel created={created} />
			) : (
				<form
					id="new-room"
					className="drp-form"
					onSubmit={(event) => void submit(event)}
				>
					{noHostname ? <NoHostnameNote what="rooms" /> : null}
					<Field
						label="Name"
						help="Guests see it."
						htmlFor="room-title"
						error={attempted ? errors.title : undefined}
					>
						<Input
							id="room-title"
							value={title}
							placeholder="Holiday photos"
							onChange={(event) => setTitle(event.target.value)}
						/>
					</Field>
					<LinkOptionsFields
						idPrefix="room"
						choices={shownChoices}
						error={attempted ? errors.options : undefined}
						onChange={(next) => {
							setTouched(true);
							setChoices(next);
						}}
					/>
					<Field
						label="Size limit (GB)"
						htmlFor="room-cap"
						optional
						help={`All guests together. Left empty: ${
							settings.data
								? formatBytes(settings.data.defaultCapBytes)
								: "the default"
						}.`}
						error={attempted ? errors.cap : undefined}
					>
						<Input
							id="room-cap"
							inputMode="decimal"
							value={capGB}
							onChange={(event) => setCapGB(event.target.value)}
						/>
					</Field>
					<Switch
						label="Allow direct transfers"
						desc="Members may send a file straight to another member's browser, without the host. It works only when both can reach each other. The other person sees your internet address. It is off unless you turn it on."
						checked={directAllowed}
						onChange={(event) => setDirectAllowed(event.target.checked)}
					/>
					{error ? (
						<Banner kind="error" title="No room was made">
							{error}
						</Banner>
					) : null}
				</form>
			)}
		</Dialog>
	);
}
