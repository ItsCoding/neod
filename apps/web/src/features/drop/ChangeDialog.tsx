import type { DropLinkView, DropRoomView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { formatWeekdayDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { refreshLinks, useDropSettings } from "./queries";

const GB = 1_000_000_000;
const DAYS = [1, 3, 7, 14, 30];

export type Changed =
	| { kind: "link" | "receive"; link: DropLinkView }
	| { kind: "room"; room: DropRoomView };

/**
 * "Change" of an open link or room: the address stays. Only what was changed is sent, so what is left alone stays as it
 * is (above all the day it ends).
 */
export function ChangeDialog({
	target,
	onClose,
}: {
	target: Changed;
	onClose: () => void;
}) {
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const current = target.kind === "room" ? target.room : target.link;
	const hadPassword = current.hasPassword;
	// A link to hand out a file has no name of its own that anyone sees, and takes nothing in.
	const takesIn = target.kind !== "link";
	const cap =
		current.capBytes ?? (takesIn ? settings.data?.defaultCapBytes : undefined);

	const [name, setName] = useState(current.title);
	const [days, setDays] = useState("");
	const [locked, setLocked] = useState(hadPassword);
	const [password, setPassword] = useState("");
	const [capText, setCapText] = useState<string>();
	const [direct, setDirect] = useState(
		target.kind === "room" && target.room.directAllowed,
	);
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const shownCap = capText ?? (cap ? String(cap / GB) : "");
	const capNumber = capText === undefined ? undefined : Number(capText);
	const nameError =
		takesIn && name.trim() === ""
			? "Give it a name, guests see it."
			: undefined;
	const passwordError = !locked
		? undefined
		: password === ""
			? hadPassword
				? undefined
				: "A password has 12 to 512 characters."
			: password.length < 12 || password.length > 512
				? "A password has 12 to 512 characters."
				: undefined;
	const capError =
		capNumber !== undefined && !(capNumber > 0 && Number.isFinite(capNumber))
			? "A size limit is a number above 0."
			: undefined;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (nameError || passwordError || capError) return;
		const patch = {
			...(takesIn && name.trim() !== current.title
				? { title: name.trim() }
				: {}),
			...(days ? { expiresDays: Number(days) } : {}),
			...(!locked && hadPassword
				? { password: null }
				: locked && password !== ""
					? { password }
					: {}),
			...(takesIn &&
			capNumber !== undefined &&
			Math.round(capNumber * GB) !== cap
				? { capBytes: Math.round(capNumber * GB) }
				: {}),
			...(target.kind === "room" && direct !== target.room.directAllowed
				? { directAllowed: direct }
				: {}),
		};
		if (Object.keys(patch).length === 0) return onClose();
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(
				(): Promise<unknown> =>
					target.kind === "room"
						? trpcClient.drop.rooms.update.mutate({ id: current.id, ...patch })
						: trpcClient.drop.links.update.mutate({ id: current.id, ...patch }),
			);
			refreshLinks(queryClient);
			toast("Saved", { kind: "success", sub: "The link stays the same." });
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};

	const shownName =
		target.kind === "link"
			? (target.link.itemName ?? current.title)
			: current.title;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={target.kind === "room" ? "Change the room" : "Change the link"}
			subtitle={`${shownName} · the link stays the same`}
			icon="edit"
			size="md"
			phone="sheet"
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="primary"
						type="submit"
						form="drop-change"
						loading={busy}
						disabled={busy}
					>
						Save
					</Button>
				</>
			}
		>
			<form
				id="drop-change"
				className="drp-form"
				onSubmit={(event) => void submit(event)}
			>
				{takesIn ? (
					<Field
						label="Name"
						help="Guests see it."
						htmlFor="change-name"
						error={attempted ? nameError : undefined}
					>
						<Input
							id="change-name"
							maxLength={80}
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
					</Field>
				) : null}
				<Field
					label="Works for"
					help="Counted from today."
					htmlFor="change-days"
				>
					<Select
						id="change-days"
						value={days}
						onChange={(event) => setDays(event.target.value)}
						options={[
							{
								value: "",
								label: `Until ${formatWeekdayDate(current.expiresAt)}, as now`,
							},
							...DAYS.map((n) => ({
								value: String(n),
								label: `${n} ${n === 1 ? "day" : "days"}`,
							})),
						]}
					/>
				</Field>
				<Switch
					label="Password"
					desc="Guests type it before they see anything."
					checked={locked}
					onChange={(event) => setLocked(event.target.checked)}
				/>
				{locked ? (
					<Field
						label={hadPassword ? "New password" : "Password"}
						help="At least 12 characters."
						htmlFor="change-password"
						error={attempted ? passwordError : undefined}
					>
						<Input
							id="change-password"
							type="password"
							autoComplete="new-password"
							placeholder={hadPassword ? "Leave empty to keep it" : undefined}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
						/>
					</Field>
				) : null}
				{takesIn ? (
					<Field
						label="Size limit for guests"
						htmlFor="change-cap"
						error={attempted ? capError : undefined}
					>
						<Input
							id="change-cap"
							inputMode="decimal"
							suffix="GB"
							value={shownCap}
							onChange={(event) => setCapText(event.target.value)}
						/>
					</Field>
				) : null}
				{target.kind === "room" ? (
					<Switch
						label="Send straight to each other"
						desc="A file goes from one browser to the other and is not stored. Each sees the other's internet address."
						checked={direct}
						onChange={(event) => setDirect(event.target.checked)}
					/>
				) : null}
				{error ? (
					<Banner kind="error" title="Nothing was changed">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
