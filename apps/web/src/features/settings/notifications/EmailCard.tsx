import { SmtpInput, type SmtpSecurity, type SmtpSettings } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input, Select } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { useRefreshNotifications } from "./queries";

const SECURITY: { value: SmtpSecurity; label: string; port: number }[] = [
	{ value: "starttls", label: "STARTTLS (usually port 587)", port: 587 },
	{ value: "tls", label: "TLS (usually port 465)", port: 465 },
	{ value: "none", label: "None (usually port 25)", port: 25 },
];

export const NO_ENCRYPTION_WARNING =
	"Nothing is encrypted: the password and the messages cross the network in the clear. Use this only for a mail server on a network you trust.";

export interface Draft {
	host: string;
	port: string;
	security: SmtpSecurity;
	user: string;
	password: string;
	from: string;
	to: string;
}

const fromSaved = (saved: SmtpSettings | null): Draft => ({
	host: saved?.host ?? "",
	port: String(saved?.port ?? 587),
	security: saved?.security ?? "starttls",
	user: saved?.user ?? "",
	password: "",
	from: saved?.from ?? "",
	to: saved?.to.join(", ") ?? "",
});

const recipients = (text: string) =>
	text
		.split(/[,;\s]+/)
		.map((a) => a.trim())
		.filter(Boolean);

/** What the form says as the server's input, or the first thing wrong with it. */
export function smtpInputOf(
	d: Draft,
): { ok: true; value: SmtpInput } | { ok: false; problem: string } {
	const port = /^\d+$/.test(d.port.trim()) ? Number(d.port.trim()) : Number.NaN;
	const parsed = SmtpInput.safeParse({
		host: d.host.trim(),
		port,
		security: d.security,
		user: d.user.trim(),
		from: d.from.trim(),
		to: recipients(d.to),
		...(d.password !== "" ? { password: d.password } : {}),
	});
	if (parsed.success) return { ok: true, value: parsed.data };
	const path = String(parsed.error.issues[0]?.path[0] ?? "");
	const problem: Record<string, string> = {
		host: "Enter the mail server's host name or address.",
		port: "Enter a port between 1 and 65535.",
		from: "Enter the address the messages come from, like neo@example.org.",
		to: "Enter one to five addresses that get the messages, separated by commas.",
		user: "The user name cannot contain line breaks.",
		password: "The password cannot contain line breaks.",
	};
	return { ok: false, problem: problem[path] ?? "Check the settings." };
}

/** Settings › Notifications › E-mail: the SMTP server of the owner. The password is write-only: this form never has it back. */
export function EmailCard({
	saved,
	secretsAvailable,
}: {
	saved: SmtpSettings | null;
	secretsAvailable: boolean;
}) {
	const toast = useToast();
	const refresh = useRefreshNotifications();
	const base = fromSaved(saved);
	const [draft, setDraft] = useState<Partial<Draft>>({});
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [error, setError] = useState<string>();
	const current: Draft = { ...base, ...draft };
	const set = (patch: Partial<Draft>) => {
		setDraft((d) => ({ ...d, ...patch }));
		setError(undefined);
	};
	const dirty = (Object.keys(draft) as (keyof Draft)[]).filter(
		(k) => draft[k] !== base[k],
	).length;
	const checked = smtpInputOf(current);
	// the password of a saved server is kept unless a new one is typed; a moved server needs it again (the server says so)
	const needsPassword =
		current.user.trim() !== "" &&
		!saved?.passwordSet &&
		current.password === "";

	const chooseSecurity = (next: SmtpSecurity) => {
		const before = SECURITY.find((s) => s.value === current.security);
		const after = SECURITY.find((s) => s.value === next);
		// the port follows the choice while it is still the usual one of the old choice
		set({
			security: next,
			...(after && Number(current.port) === before?.port
				? { port: String(after.port) }
				: {}),
		});
	};

	const discard = () => {
		setDraft({});
		setError(undefined);
	};

	const save = async () => {
		if (!checked.ok) {
			setError(checked.problem);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.notifications.setSmtp.mutate(checked.value);
			setDraft({});
			await refresh();
			toast("E-mail settings saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const sendTest = async () => {
		setTesting(true);
		try {
			const r = await trpcClient.notifications.testEmail.mutate();
			toast(r.message, { kind: r.ok ? "success" : "error" });
			await refresh();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setTesting(false);
		}
	};

	return (
		<section aria-label="E-mail">
			<Card
				title="E-mail"
				subtitle="Through your own mail server (SMTP). Messages go to the addresses below."
				actions={
					<Button
						size="sm"
						icon="send"
						loading={testing}
						onClick={() => void sendTest()}
						{...(!saved
							? { disabledReason: "Save the e-mail settings first." }
							: dirty > 0
								? { disabledReason: "Save your changes first." }
								: {})}
					>
						Send a test
					</Button>
				}
			>
				<div className="stack-16">
					{!secretsAvailable ? (
						<Banner kind="warn" title="The password cannot be stored here">
							This host has no data key, so a password cannot be kept encrypted.
							Without a password only a server that needs no login works.
						</Banner>
					) : null}
					<div className="grid grid-2">
						<Field label="SMTP server" htmlFor="mail-host">
							<Input
								id="mail-host"
								mono
								autoComplete="off"
								value={current.host}
								onChange={(e) => set({ host: e.target.value })}
							/>
						</Field>
						<Field label="Security" htmlFor="mail-security">
							<Select
								id="mail-security"
								value={current.security}
								options={SECURITY.map(({ value, label }) => ({ value, label }))}
								onChange={(e) => chooseSecurity(e.target.value as SmtpSecurity)}
							/>
						</Field>
					</div>
					<div className="grid grid-2">
						<Field label="Port" htmlFor="mail-port">
							<Input
								id="mail-port"
								mono
								inputMode="numeric"
								autoComplete="off"
								value={current.port}
								onChange={(e) => set({ port: e.target.value })}
							/>
						</Field>
						<Field
							label="User name"
							htmlFor="mail-user"
							optional
							help="Leave empty for a server that needs no login."
						>
							<Input
								id="mail-user"
								mono
								autoComplete="off"
								value={current.user}
								onChange={(e) => set({ user: e.target.value })}
							/>
						</Field>
					</div>
					{current.security === "none" ? (
						<Banner kind="warn" title="No encryption">
							{NO_ENCRYPTION_WARNING}
						</Banner>
					) : null}
					<Field
						label="Password"
						htmlFor="mail-password"
						optional
						help={
							saved?.passwordSet
								? "A password is stored, encrypted on this host. Type a new one to replace it. It is never shown again."
								: "Stored encrypted on this host. Never shown again."
						}
					>
						<Input
							id="mail-password"
							type="password"
							autoComplete="new-password"
							placeholder={saved?.passwordSet ? "Not changed" : ""}
							value={current.password}
							onChange={(e) => set({ password: e.target.value })}
						/>
					</Field>
					<div className="grid grid-2">
						<Field label="From" htmlFor="mail-from">
							<Input
								id="mail-from"
								mono
								autoComplete="off"
								value={current.from}
								onChange={(e) => set({ from: e.target.value })}
							/>
						</Field>
						<Field
							label="To"
							htmlFor="mail-to"
							help="Up to five addresses, separated by commas."
						>
							<Input
								id="mail-to"
								mono
								autoComplete="off"
								value={current.to}
								onChange={(e) => set({ to: e.target.value })}
							/>
						</Field>
					</div>
					{error ? (
						<Banner kind="error" title="The e-mail settings were not saved">
							{error}
						</Banner>
					) : null}
					<FormFooter
						dirtyCount={dirty}
						saving={busy}
						{...(!checked.ok
							? { disabledReason: checked.problem }
							: needsPassword
								? { disabledReason: "Enter the password for that user." }
								: {})}
						onSave={() => void save()}
						onDiscard={discard}
					/>
				</div>
			</Card>
		</section>
	);
}
