import { type TotpBeginResult, TotpConfirmInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { encode } from "uqr";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, CopyField, Field, Input } from "@/components/ui/fields";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { copyText } from "@/lib/hooks";
import { totpStatusQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";

type Step = "scan" | "code" | "codes";

/**
 * Turns on two-factor: the QR code and secret of the pending secret, the first code from the app, then the
 * recovery codes. The codes live only in this component: they are never stored in the query cache and nothing
 * fetches them again. Once they are shown the dialog cannot be dismissed until the user confirms they are saved.
 */
export function TotpSetupDialog({
	begin,
	onClose,
}: {
	begin: TotpBeginResult;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [step, setStep] = useState<Step>("scan");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [codes, setCodes] = useState<string[]>([]);
	const [saved, setSaved] = useState(false);

	const spaced = begin.secret.replace(/(.{4})(?=.)/g, "$1 ");
	const parsed = TotpConfirmInput.safeParse({ code: code.replace(/\s/g, "") });
	const recoveryFile = useMemo(
		() =>
			`data:text/plain;charset=utf-8,${encodeURIComponent(codes.join("\n"))}`,
		[codes],
	);

	const confirm = async () => {
		if (!parsed.success) return;
		setBusy(true);
		setError(undefined);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.totp.confirm.mutate(parsed.data),
			);
			setCodes(result.recoveryCodes);
			setStep("codes");
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const done = () => {
		// Drop the codes before the status refetch: the card then shows "on" and nothing holds the codes.
		setCodes([]);
		void queryClient.invalidateQueries({ queryKey: totpStatusQueryKey });
		onClose();
	};

	const footer = {
		scan: (
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button variant="primary" onClick={() => setStep("code")}>
					Next
				</Button>
			</>
		),
		code: (
			<>
				<Button onClick={() => setStep("scan")}>Back</Button>
				<Button
					variant="primary"
					disabled={busy || !parsed.success}
					onClick={() => void confirm()}
				>
					Turn on two-factor
				</Button>
			</>
		),
		codes: (
			<Button variant="primary" disabled={!saved} onClick={done}>
				Done
			</Button>
		),
	}[step];

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Set up two-factor authentication"
			subtitle="Authenticator app (TOTP)"
			icon="shield"
			size="md"
			phone="full"
			persistent={step === "codes"}
			footer={footer}
		>
			{step === "scan" ? (
				<>
					<p className="muted t13">
						Scan this code with an authenticator app such as 1Password, Aegis or
						Google Authenticator.
					</p>
					<div className="set-qr-wrap">
						<div className="set-qr">
							<QrCode
								value={begin.otpauthUri}
								label="QR code for the authenticator app"
							/>
						</div>
						<div className="min0">
							<div className="label">Cannot scan?</div>
							<p className="help">Enter this key manually.</p>
							<div className="mt8">
								<CopyField value={spaced} label="Setup key" />
							</div>
						</div>
					</div>
				</>
			) : null}

			{step === "code" ? (
				<>
					<p className="muted t13">
						Enter the 6-digit code your app shows now. It changes every 30
						seconds.
					</p>
					<Field
						label="6-digit code"
						htmlFor="totp-setup-code"
						className="mt16"
					>
						<Input
							id="totp-setup-code"
							mono
							autoComplete="one-time-code"
							value={code}
							onChange={(event) => setCode(event.target.value)}
						/>
					</Field>
					{error ? (
						<Banner kind="error" title="Not turned on">
							{error}
						</Banner>
					) : null}
				</>
			) : null}

			{step === "codes" ? (
				<>
					<p className="muted t13">
						Keep these one-time codes somewhere safe. Each works once if you
						lose your phone. They are shown only now.
					</p>
					<div className="set-codes">
						{codes.map((recovery) => (
							<code key={recovery}>{recovery}</code>
						))}
					</div>
					<div className="flex gap-2 mt12">
						<Button
							size="sm"
							icon="copy"
							onClick={() => void copyText(codes.join("\n"))}
						>
							Copy all
						</Button>
						<Button asChild size="sm">
							<a href={recoveryFile} download="neo-recovery-codes.txt">
								Download
							</a>
						</Button>
					</div>
					<div className="mt16">
						<Checkbox
							name="saved"
							checked={saved}
							onChange={(event) => setSaved(event.target.checked)}
							label="I have stored these recovery codes"
						/>
					</div>
				</>
			) : null}
		</Dialog>
	);
}

/** A QR code drawn as one SVG path from the encoder's module matrix. No network, no innerHTML. */
function QrCode({ value, label }: { value: string; label: string }) {
	const { size, data } = useMemo(
		() => encode(value, { ecc: "M", border: 0 }),
		[value],
	);
	const path = useMemo(
		() =>
			data
				.flatMap((row, y) =>
					row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])),
				)
				.join(""),
		[data],
	);
	return (
		<svg
			role="img"
			aria-label={label}
			viewBox={`-4 -4 ${size + 8} ${size + 8}`}
			shapeRendering="crispEdges"
		>
			<path d={path} fill="#000" />
		</svg>
	);
}
