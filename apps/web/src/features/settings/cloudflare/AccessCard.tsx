import {
	AccessDefaultsInput,
	type AccessSessionDuration,
	type CloudflareStatus,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Field, Input, Select } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { errorText } from "../format";
import { EmailList } from "./EmailList";
import { LoginMethodsSection } from "./LoginMethodsSection";
import { refreshCloudflare } from "./queries";

const SESSIONS: { value: AccessSessionDuration; label: string }[] = [
	{ value: "30m", label: "30 minutes" },
	{ value: "6h", label: "6 hours" },
	{ value: "24h", label: "24 hours (default)" },
	{ value: "7d", label: "7 days" },
	{ value: "30d", label: "30 days" },
];

const TEAM_SUFFIX = ".cloudflareaccess.com";

/** The server keeps the whole name (`myteam.cloudflareaccess.com`); the field takes the label. A pasted full name or address works too. */
export function teamLabel(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/\/.*$/, "")
		.replace(new RegExp(`${TEAM_SUFFIX.replace(/\./g, "\\.")}$`), "");
}

/** Zero Trust team and the default Access policy new protected hostnames start from. */
export function AccessCard({ status }: { status: CloudflareStatus }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const access = status.access;
	const savedTeam = teamLabel(access.teamDomain ?? "");
	const form = useFollowing({
		team: savedTeam,
		session: access.sessionDuration,
		emails: access.defaultEmails,
	});
	const { team, session, emails } = form.value;
	const set = (patch: Partial<typeof form.value>) =>
		form.set((v) => ({ ...v, ...patch }));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const teamChanged = teamLabel(team) !== savedTeam;
	const emailsChanged =
		emails.length !== access.defaultEmails.length ||
		emails.some((email, i) => email !== access.defaultEmails[i]);
	const dirtyCount =
		(teamChanged ? 1 : 0) +
		(session !== access.sessionDuration ? 1 : 0) +
		(emailsChanged ? 1 : 0);

	const input = {
		teamDomain: teamLabel(team),
		sessionDuration: session,
		defaultEmails: emails,
	};
	const parsed = AccessDefaultsInput.safeParse(input);
	const teamError = AccessDefaultsInput.shape.teamDomain.safeParse(
		input.teamDomain,
	).success
		? undefined
		: "Use lowercase letters, digits or hyphens, for example myteam.";
	const usable = status.configured && Boolean(status.token?.valid);

	const discard = () => {
		form.load();
		setError(undefined);
	};

	const save = async () => {
		if (!parsed.success) return;
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.cloudflare.accessDefaults.mutate(parsed.data),
			);
			form.saved(form.value, {
				team: teamLabel(parsed.data.teamDomain),
				session: parsed.data.sessionDuration,
				emails: parsed.data.defaultEmails,
			});
			await refreshCloudflare(queryClient);
			toast("Access policy saved", { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section aria-label="Zero Trust and default Access policy">
			<Card
				title="Zero Trust and default Access policy"
				subtitle="Applied to every new hostname you protect with Cloudflare Access. Existing hostnames keep their own allowed emails until you change them; the login methods below also apply to every name that follows the default."
			>
				<div className="stack-16">
					{!usable ? (
						<Banner kind="info" title="Add the API token first">
							The team and the policy are read from and written to your
							Cloudflare account.
						</Banner>
					) : null}
					<Field
						label="Team name"
						htmlFor="cf-team"
						error={dirtyCount > 0 ? teamError : undefined}
						help="Visitors see this address at the login screen. Create the team in Cloudflare Zero Trust (the free plan is enough)."
					>
						<Input
							id="cf-team"
							mono
							value={team}
							disabled={!usable}
							suffix={TEAM_SUFFIX}
							invalid={dirtyCount > 0 && Boolean(teamError)}
							onChange={(event) => set({ team: event.target.value })}
						/>
					</Field>
					<div className="field">
						<div className="label">Allowed emails</div>
						<EmailList
							id="cf-emails"
							label="Add an allowed email"
							emails={emails}
							onChange={(next) => set({ emails: next })}
						/>
						<div className="help">
							These people may sign in to protected hostnames.
						</div>
					</div>
					<Field
						label="Session duration"
						htmlFor="cf-session"
						help="How long a visitor stays signed in."
					>
						<Select
							id="cf-session"
							value={session}
							disabled={!usable}
							options={SESSIONS}
							onChange={(event) =>
								set({ session: event.target.value as AccessSessionDuration })
							}
						/>
					</Field>
					<LoginMethodsSection status={status} usable={usable} />
					{error ? (
						<Banner kind="error" title="The policy was not saved">
							{error}
						</Banner>
					) : null}
					<ChangedMeanwhile show={form.meanwhile} onLoad={form.load} />
					<FormFooter
						dirtyCount={dirtyCount}
						saving={busy}
						disabledReason={
							!usable
								? "Add the API token first."
								: parsed.success
									? undefined
									: (teamError ??
										"Check the team name and the allowed emails first.")
						}
						onSave={() => void save()}
						onDiscard={discard}
					/>
				</div>
			</Card>
		</section>
	);
}
