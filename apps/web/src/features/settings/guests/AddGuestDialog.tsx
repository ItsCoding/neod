import {
	type GuestAppChoice,
	type GuestLink,
	PersonEmail,
	PersonShortName,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { useSignInList } from "@/features/app-access/queries";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText, neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { shortFrom } from "./model";
import { guestsKey, useGuestApps } from "./queries";
import "./guests.css";

type Errors = { name?: string; email?: string; short?: string };

function check(name: string, email: string, short: string): Errors {
	const errors: Errors = {};
	if (!name.trim()) errors.name = "Enter a name.";
	if (!PersonEmail.safeParse(email.trim()).success)
		errors.email = "Enter an e-mail address.";
	if (!/^[a-z0-9_.-]+$/.test(short)) errors.short = "Use a-z, 0-9 and hyphens.";
	else if (!PersonShortName.safeParse(short).success)
		errors.short = "Start with a letter, and use up to 32 characters.";
	return errors;
}

/** The name of an app and where it is, with a word where its address asks for no sign-in of neod. */
function useAppLines(apps: readonly GuestAppChoice[]) {
	const addresses = useSignInList()?.addresses ?? [];
	return apps.map((app) => {
		const host = addresses.find((a) => a.id === app.id)?.host ?? "";
		const note = app.auth === "login" ? "" : "no “Sign in with neod” yet";
		return { ...app, line: [host, note].filter(Boolean).join(" · ") };
	});
}

export function AddGuestDialog({
	onAdded,
	onClose,
}: {
	/** The link is handed on in memory only. */
	onAdded: (name: string, link: GuestLink) => void;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const appList = useGuestApps();
	const apps = useAppLines(appList.data ?? []);
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [typedShort, setTypedShort] = useState<string>();
	const [chosen, setChosen] = useState<string[]>([]);
	const [errors, setErrors] = useState<Errors>({});
	const [failed, setFailed] = useState<string>();
	const [busy, setBusy] = useState(false);
	const short = typedShort ?? shortFrom(name);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		const wrong = check(name, email, short);
		setErrors(wrong);
		setFailed(undefined);
		if (Object.keys(wrong).length > 0) return;
		const input = {
			name: name.trim(),
			email: email.trim(),
			shortName: short,
			apps: chosen,
		};
		const opened = apps.filter((a) => chosen.includes(a.id));
		setBusy(true);
		try {
			// not a mutation of the query client: its cache would keep the link
			const link = await retry(() => trpcClient.guests.add.mutate(input), {
				summary: [
					`A new guest, ${input.name}, gets a link to set up a passkey.`,
					...(opened.length > 0
						? [
								`${input.name} can open ${opened.map((a) => a.label).join(", ")}.`,
							]
						: []),
				],
			});
			void queryClient.invalidateQueries({ queryKey: guestsKey });
			onAdded(input.name, link);
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return;
			const message = errorText(cause, "The guest was not added. Try again.");
			if (neoCode(cause) === "CONFLICT" && /e-mail/i.test(message))
				setErrors({ email: message });
			else if (neoCode(cause) === "CONFLICT" && /short name/i.test(message))
				setErrors({ short: message });
			else setFailed(message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(next) => !next && !busy && onClose()}
			title="Add guest"
			subtitle="You get a link to send to them."
			icon="user-plus"
			phone="full"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						type="submit"
						form="add-guest-form"
						loading={busy}
						disabled={busy}
					>
						Add and make link
					</Button>
				</>
			}
		>
			<form
				id="add-guest-form"
				className="stack-16"
				noValidate
				onSubmit={(e) => void submit(e)}
			>
				<Field label="Name" htmlFor="gs-name" error={errors.name}>
					<Input
						id="gs-name"
						autoComplete="off"
						maxLength={100}
						invalid={Boolean(errors.name)}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field
					label="E-mail"
					htmlFor="gs-email"
					error={errors.email}
					help="neod sends nothing to it. Apps know the person by it."
				>
					<Input
						id="gs-email"
						type="email"
						autoComplete="off"
						invalid={Boolean(errors.email)}
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
				</Field>
				<Field
					label="Short name"
					htmlFor="gs-short"
					error={errors.short}
					help="What apps see as the user name."
				>
					<Input
						id="gs-short"
						mono
						autoComplete="off"
						maxLength={32}
						invalid={Boolean(errors.short)}
						value={short}
						onChange={(e) => setTypedShort(e.target.value)}
					/>
				</Field>
				<fieldset className="field">
					<legend className="label">Apps</legend>
					{apps.length > 0 ? (
						<div className="gs-apps">
							{apps.map((app) => (
								<div key={app.id}>
									<Checkbox
										label={app.label}
										desc={app.line || undefined}
										checked={chosen.includes(app.id)}
										onChange={(e) =>
											setChosen((have) =>
												e.target.checked
													? [...have, app.id]
													: have.filter((id) => id !== app.id),
											)
										}
									/>
								</div>
							))}
						</div>
					) : (
						<p className="help">
							{appList.data
								? "No app has an address of its own yet."
								: appList.isError
									? "The apps could not be read."
									: "Loading the apps…"}
						</p>
					)}
					<p className="help">
						Nothing is ticked: a new guest has no apps. VS Code is never for
						guests. Ticking an app does not switch its sign-in on.
					</p>
				</fieldset>
				{failed ? (
					<Banner kind="error" title="Not added">
						{failed}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
