import type { DropLinkCreated } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { LINKS_KEY, useDropSettings } from "./queries";

const GB = 1_000_000_000;
const DAYS = [1, 3, 7, 14, 30];

/** "Let someone send me files": makes a link that only takes files. */
export function UploadLinkDialog({
	onClose,
	onMade,
}: {
	onClose: () => void;
	/** The link with its address; the page shows it. */
	onMade: (made: DropLinkCreated) => void;
}) {
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [title, setTitle] = useState("");
	const [days, setDays] = useState<string>();
	const [locked, setLocked] = useState(false);
	const [password, setPassword] = useState("");
	const [capText, setCapText] = useState<string>();
	const [attempted, setAttempted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;

	const shownDays = days ?? String(settings.data?.defaultExpiryDays ?? 7);
	const defaultCap = settings.data?.defaultCapBytes;
	const shownCap = capText ?? (defaultCap ? String(defaultCap / GB) : "");
	const capNumber =
		capText === undefined || capText.trim() === ""
			? undefined
			: Number(capText);
	const titleError =
		title.trim() === ""
			? "Say what the link is for, guests see it."
			: undefined;
	const passwordError =
		locked && (password.length < 12 || password.length > 512)
			? "A password has 12 to 512 characters."
			: undefined;
	const capError =
		capNumber !== undefined && !(capNumber > 0 && Number.isFinite(capNumber))
			? "A size limit is a number above 0."
			: undefined;

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		setAttempted(true);
		if (titleError || passwordError || capError || noHostname) return;
		setBusy(true);
		setError(undefined);
		try {
			const made = await retryAfterConfirm(() =>
				trpcClient.drop.links.create.mutate({
					kind: "upload",
					title: title.trim(),
					expiresDays: Number(shownDays),
					...(locked ? { password } : {}),
					...(capNumber === undefined
						? {}
						: { capBytes: Math.round(capNumber * GB) }),
				}),
			);
			await queryClient.invalidateQueries({ queryKey: LINKS_KEY });
			onMade(made);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Let someone send me files"
			subtitle="They get a link that only takes files. They see nothing of yours."
			icon="inbox"
			size="md"
			phone="sheet"
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					{noHostname ? (
						<Button variant="primary" asChild>
							<NavLink href="/drop/settings">Set it up</NavLink>
						</Button>
					) : (
						<Button
							variant="primary"
							type="submit"
							form="new-upload-link"
							loading={busy}
							disabled={busy}
						>
							Make link
						</Button>
					)}
				</>
			}
		>
			{noHostname ? (
				<Banner kind="info" title="This needs a public address">
					Set one up once in Drop settings.
				</Banner>
			) : (
				<form
					id="new-upload-link"
					className="drp-form"
					onSubmit={(event) => void submit(event)}
				>
					<Field
						label="Name"
						help="Guests see it."
						htmlFor="link-title"
						error={attempted ? titleError : undefined}
					>
						<Input
							id="link-title"
							maxLength={80}
							value={title}
							placeholder="Photos from the trip"
							onChange={(event) => setTitle(event.target.value)}
						/>
					</Field>
					<Field
						label="Works for"
						help="Counted from today."
						htmlFor="link-days"
					>
						<Select
							id="link-days"
							value={shownDays}
							onChange={(event) => setDays(event.target.value)}
							options={[...new Set([...DAYS, Number(shownDays)])]
								.sort((a, b) => a - b)
								.map((n) => ({
									value: String(n),
									label: `${n} ${n === 1 ? "day" : "days"}`,
								}))}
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
							label="Password"
							help="At least 12 characters."
							htmlFor="link-password"
							error={attempted ? passwordError : undefined}
						>
							<Input
								id="link-password"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
							/>
						</Field>
					) : null}
					<Field
						label="Size limit for guests"
						htmlFor="link-cap"
						error={attempted ? capError : undefined}
					>
						<Input
							id="link-cap"
							inputMode="decimal"
							suffix="GB"
							value={shownCap}
							onChange={(event) => setCapText(event.target.value)}
						/>
					</Field>
					{error ? (
						<Banner kind="error" title="No link was made">
							{error}
						</Banner>
					) : null}
				</form>
			)}
		</Dialog>
	);
}
