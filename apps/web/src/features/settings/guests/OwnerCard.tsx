import { type OwnerDetails, PersonEmail, PersonShortName } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText, neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { ownerKey } from "./queries";

export const SET_EMAIL_FIRST =
	"Set your e-mail first. Guests need it, and an app that signs you in by e-mail gets none until then.";

type Draft = { email: string; shortName: string; displayName: string };
type Errors = { email?: string; short?: string };

const draftOf = (owner: OwnerDetails): Draft => ({
	email: owner.email ?? "",
	shortName: owner.shortName,
	displayName: owner.displayName,
});

function check(draft: Draft): Errors {
	const errors: Errors = {};
	const email = draft.email.trim();
	if (email && !PersonEmail.safeParse(email).success)
		errors.email = "Enter an e-mail address.";
	if (!PersonShortName.safeParse(draft.shortName).success)
		errors.short =
			"Use a-z, 0-9, dots, hyphens and _, up to 32, starting with a letter or _.";
	return errors;
}

/** What apps are told about the owner. */
export function OwnerCard({ owner }: { owner: OwnerDetails }) {
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	// only what was typed: everything else follows the server
	const [typed, setTyped] = useState<Partial<Draft>>({});
	const [errors, setErrors] = useState<Errors>({});
	const [failed, setFailed] = useState<string>();
	const [busy, setBusy] = useState(false);
	const stored = draftOf(owner);
	const draft = { ...stored, ...typed };
	const dirty =
		draft.email.trim() !== stored.email ||
		draft.shortName !== stored.shortName ||
		draft.displayName.trim() !== stored.displayName;
	const type = (patch: Partial<Draft>) =>
		setTyped((have) => ({ ...have, ...patch }));

	const save = async (event: FormEvent) => {
		event.preventDefault();
		if (busy || !dirty) return;
		const wrong = check(draft);
		setErrors(wrong);
		setFailed(undefined);
		if (Object.keys(wrong).length > 0) return;
		setBusy(true);
		try {
			await retry(() =>
				trpcClient.appLogin.owner.set.mutate({
					shortName: draft.shortName,
					email: draft.email.trim() || null,
					displayName: draft.displayName.trim(),
				}),
			);
			await queryClient.invalidateQueries({ queryKey: ownerKey });
			setTyped({});
			toast("Saved", { kind: "success" });
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return;
			const message = errorText(cause, "Your details were not saved.");
			if (neoCode(cause) === "CONFLICT" && /short name/i.test(message))
				setErrors({ short: message });
			else if (neoCode(cause) === "CONFLICT" && /e-mail/i.test(message))
				setErrors({ email: message });
			else setFailed(message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Card title="You, as apps see you" className="gs-card">
			<form className="stack-16" noValidate onSubmit={(e) => void save(e)}>
				{failed ? (
					<Banner kind="error" title="Not saved">
						{failed}
					</Banner>
				) : null}
				<Field label="E-mail" htmlFor="gs-own-email" error={errors.email}>
					<Input
						id="gs-own-email"
						type="email"
						autoComplete="off"
						invalid={Boolean(errors.email)}
						value={draft.email}
						onChange={(e) => type({ email: e.target.value })}
					/>
				</Field>
				<Field
					label="Short name"
					htmlFor="gs-own-short"
					error={errors.short}
					help="Apps keep your account under the short name. If you change it, an app may give you a new, empty account."
				>
					<Input
						id="gs-own-short"
						mono
						autoComplete="off"
						maxLength={32}
						invalid={Boolean(errors.short)}
						value={draft.shortName}
						onChange={(e) => type({ shortName: e.target.value })}
					/>
				</Field>
				<Field label="Name" htmlFor="gs-own-name">
					<Input
						id="gs-own-name"
						autoComplete="off"
						maxLength={100}
						value={draft.displayName}
						onChange={(e) => type({ displayName: e.target.value })}
					/>
				</Field>
				<div>
					<Button
						variant="primary"
						type="submit"
						loading={busy}
						disabled={busy || !dirty}
					>
						Save
					</Button>
				</div>
			</form>
		</Card>
	);
}
