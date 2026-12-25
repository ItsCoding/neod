import {
	INFRASTRUCTURE_HINT,
	type MachineTarget,
	type PublicHostname,
	type Stack,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	Field,
	Input,
	RadioCards,
	Select,
	Switch,
} from "@/components/ui/fields";
import { useWidening } from "@/features/app-access/widening";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { serviceTargets } from "@/features/docker/targets";
import {
	refreshPublishing,
	useIdentityProviders,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { messageOf, useStackDetail } from "@/features/docker/useStacks";
import { LoginMethodChoice } from "@/features/settings/cloudflare/ProviderChecklist";
import { trpcClient } from "@/lib/trpc";

const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Add or edit a public hostname of a stack or of a machine (a Cloudflare Tunnel name, optionally behind Cloudflare Access).
 * With no `stackName` a stack picker is shown first (the Public URLs dialog opens it that way).
 */
export function HostnameDialog({
	open,
	onOpenChange,
	stackName,
	stacks = [],
	zones,
	edit,
	suggest = "",
	machine,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	stackName?: string;
	stacks?: Stack[];
	zones: string[];
	edit?: PublicHostname;
	suggest?: string;
	/**
	 * A machine instead of a stack. The name has its own target on the machine: the port and scheme (and the certificate
	 * check) are picked here, the address is pinned by the server when the name is saved. `ip` is the address the machine
	 * reports now; a name is served only while it points at that address. `defaults` fills a new name (the machine's first
	 * web address) or an edit with no target yet.
	 */
	machine?: {
		name: string;
		running: boolean;
		ip: string | null;
		defaults: MachineTarget;
	};
}) {
	const queryClient = useQueryClient();
	const widening = useWidening();
	const [stack, setStack] = useState(
		machine ? "" : (edit?.stack ?? stackName ?? stacks[0]?.name ?? ""),
	);
	const detail = useStackDetail(stack);
	const choices = serviceTargets(detail.data?.services ?? []);
	const [label, setLabel] = useState(edit?.label ?? suggest);
	const [zone, setZone] = useState(edit?.zone ?? zones[0] ?? "");
	const [target, setTarget] = useState(
		edit ? `${edit.service}:${edit.port}` : "",
	);
	const [mode, setMode] = useState<"access" | "public">(
		edit?.access.mode ?? "access",
	);
	const [emails, setEmails] = useState<string[]>(
		edit?.access.mode === "access" ? edit.access.emails : [],
	);
	// undefined = follow the default login methods (Settings > Cloudflare)
	const [idpIds, setIdpIds] = useState<string[] | undefined>(
		edit?.access.mode === "access" ? edit.access.idpIds : undefined,
	);
	const status = useTunnelStatus(open && mode === "access");
	const providers = useIdentityProviders(
		open && mode === "access" && idpIds !== undefined,
	);
	const [mail, setMail] = useState("");
	const [mailError, setMailError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	// a machine's name: where it is served on the machine (pinned by the server with the machine's current address)
	const start = edit?.target ?? machine?.defaults;
	const [port, setPort] = useState(String(start?.port ?? 8080));
	const [scheme, setScheme] = useState<"http" | "https">(
		start?.scheme ?? "http",
	);
	const [tlsInsecure, setTlsInsecure] = useState(start?.tlsInsecure ?? false);
	// the owner's "this machine really is the router / a DNS server": offered once the server refused such an address
	const [acknowledge, setAcknowledge] = useState(false);
	const offerAcknowledge =
		acknowledge || (error?.includes(INFRASTRUCTURE_HINT) ?? false);
	const portNumber = Number(port);
	const portValid =
		Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
	const machineTarget: MachineTarget = {
		port: portNumber,
		scheme,
		tlsInsecure: scheme === "https" && tlsInsecure,
	};
	// A name of a machine is pinned to an address. Saving it again pins the current one: needed when the name has no target, or
	// when the name points at another address than the machine reports (the "save again" of a name that is not served). A
	// stopped machine reports no address (`ip` null), so there is nothing to pin and an access-only change is not stale.
	const stale =
		edit !== undefined &&
		machine !== undefined &&
		(edit.target === null ||
			(machine.ip !== null && edit.target.host !== machine.ip));
	const repin =
		machine !== undefined &&
		(edit === undefined ||
			stale ||
			edit.target === null ||
			edit.target.port !== machineTarget.port ||
			edit.target.scheme !== machineTarget.scheme ||
			edit.target.tlsInsecure !== machineTarget.tlsInsecure);

	// The service list arrives after the stack detail: pick the first one then (never a stale default, M3 bug 5).
	useEffect(() => {
		if (!target && choices[0])
			setTarget(`${choices[0].service}:${choices[0].port}`);
	}, [target, choices]);
	useEffect(() => {
		if (!zone && zones[0]) setZone(zones[0]);
	}, [zone, zones]);

	const labelError =
		label === ""
			? undefined
			: LABEL_RE.test(label)
				? undefined
				: "Use only a-z, 0-9 and hyphens (no dots or spaces).";
	const chosen = choices.find((c) => `${c.service}:${c.port}` === target);
	const pointsAt = machine
		? portValid
			? `${machine.ip ?? "the machine's address"}:${portNumber} ${scheme}`
			: null
		: chosen
			? `${chosen.service}:${chosen.port}`
			: null;
	const ready =
		(machine !== undefined || stack !== "") &&
		label !== "" &&
		!labelError &&
		zone !== "" &&
		pointsAt !== null &&
		(!repin || machine?.running === true) &&
		(mode === "public" ||
			(emails.length > 0 && (idpIds === undefined || idpIds.length > 0)));

	const addMail = () => {
		const value = mail.trim();
		if (!EMAIL_RE.test(value)) {
			setMailError("Enter a valid e-mail address.");
			return;
		}
		setMailError(undefined);
		if (!emails.includes(value)) setEmails([...emails, value]);
		setMail("");
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!ready) return;
		setBusy(true);
		setError(undefined);
		const access =
			mode === "access"
				? {
						mode: "access" as const,
						emails,
						...(idpIds ? { idpIds } : {}),
					}
				: { mode: "public" as const };
		try {
			if (machine) {
				const ack = acknowledge ? { acknowledgeInfrastructure: true } : {};
				// an edit sends the target only when it re-pins the machine's address; a change of the access alone does not
				await widening((extra) =>
					edit
						? trpcClient.machines.hostnames.update.mutate({
								id: edit.id,
								access,
								...(repin ? { target: machineTarget, ...ack } : {}),
								...extra,
							})
						: trpcClient.machines.hostnames.add.mutate({
								machine: machine.name,
								label,
								zone,
								access,
								target: machineTarget,
								...ack,
								...extra,
							}),
				);
				void refreshPublishing(queryClient, { machine: machine.name });
			} else if (chosen) {
				if (edit) {
					await widening((extra) =>
						trpcClient.stacks.publishing.hostnames.update.mutate({
							id: edit.id,
							access,
							service: chosen.service,
							port: chosen.port,
							...extra,
						}),
					);
				} else {
					await widening((extra) =>
						trpcClient.stacks.publishing.hostnames.add.mutate({
							name: stack,
							spec: {
								label,
								zone,
								service: chosen.service,
								port: chosen.port,
								access,
							},
							...extra,
						}),
					);
				}
				void refreshPublishing(queryClient, { stack });
			}
			onOpenChange(false);
		} catch (cause) {
			// the question was cancelled: nothing was saved, and the dialog stays as it is
			if (!(cause instanceof ConfirmCancelledError))
				setError(messageOf(cause, "The address could not be saved."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title={edit ? `Edit ${edit.hostname}` : "Add public address"}
			subtitle="Cloudflare Tunnel · rules are managed by neod"
			icon="tunnel"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						variant="primary"
						type="submit"
						form="hostname-form"
						disabled={!ready || busy}
						loading={busy}
					>
						{edit ? (stale ? "Save again" : "Save changes") : "Add address"}
					</Button>
				</>
			}
		>
			<form id="hostname-form" className="stack-16" onSubmit={submit}>
				{!stackName && !edit && !machine ? (
					<Field label="Stack" htmlFor="hn-stack">
						<Select
							id="hn-stack"
							value={stack}
							options={stacks.map((s) => ({ value: s.name, label: s.name }))}
							onChange={(e) => {
								setStack(e.target.value);
								setTarget("");
							}}
						/>
					</Field>
				) : null}
				<Field
					label="Public address"
					htmlFor="hn-label"
					error={labelError}
					help="neod creates the DNS record (a CNAME to the tunnel) in your Cloudflare zone."
				>
					<div className="dkr-hostrow">
						<div className="grow">
							<Input
								id="hn-label"
								mono
								value={label}
								placeholder="app"
								disabled={Boolean(edit)}
								invalid={Boolean(labelError)}
								aria-label="Subdomain"
								onChange={(e) => setLabel(e.target.value.toLowerCase())}
							/>
						</div>
						<span className="dim">.</span>
						<div className="dkr-zone">
							<Select
								value={zone}
								aria-label="Zone"
								disabled={Boolean(edit) || zones.length < 2}
								options={zones.length ? zones : [""]}
								onChange={(e) => setZone(e.target.value)}
							/>
						</div>
					</div>
				</Field>
				{machine ? (
					<Field
						label="Points at"
						help="The machine's address as it reports now. The name is served only while the machine keeps this address; otherwise save it again."
					>
						<code className="mono">
							{machine.ip
								? `${machine.ip}:${port || "…"} ${scheme}`
								: "the machine's address once it runs"}
						</code>
					</Field>
				) : (
					<Field
						label="Service"
						htmlFor="hn-service"
						help="The ports this stack's services listen on. The tunnel reaches them over the internal network."
					>
						<Select
							id="hn-service"
							value={target}
							onChange={(e) => setTarget(e.target.value)}
							options={
								choices.length
									? choices.map((c) => ({
											value: `${c.service}:${c.port}`,
											label: `${c.service} : ${c.port}`,
										}))
									: [
											{
												value: "",
												label: detail.isPending
													? "Loading services…"
													: "No ports found in the compose file",
												disabled: true,
											},
										]
							}
						/>
					</Field>
				)}
				{machine ? (
					<>
						<Field
							label="Port"
							htmlFor="hn-port"
							error={
								port !== "" && !portValid
									? "Use a port from 1 to 65535."
									: undefined
							}
							help={`The port of ${machine.name} that the name is served on.`}
						>
							<Input
								id="hn-port"
								mono
								type="number"
								min={1}
								max={65535}
								value={port}
								invalid={!portValid && port !== ""}
								onChange={(e) => setPort(e.target.value)}
							/>
						</Field>
						<Field label="The machine speaks" htmlFor="hn-scheme">
							<Select
								id="hn-scheme"
								value={scheme}
								options={[
									{ value: "http", label: "HTTP" },
									{ value: "https", label: "HTTPS" },
								]}
								onChange={(e) => {
									setScheme(e.target.value === "https" ? "https" : "http");
									setTlsInsecure(false);
								}}
							/>
						</Field>
						{scheme === "https" ? (
							<Switch
								label="Accept a self-signed certificate"
								desc="Skips the check of the machine's own certificate. The connection from the gateway to the machine stays on your LAN."
								checked={tlsInsecure}
								onChange={(e) => setTlsInsecure(e.target.checked)}
							/>
						) : null}
						{offerAcknowledge ? (
							<Switch
								label="This machine is that device"
								desc="It really is the router or a DNS server (Pi-hole, AdGuard Home, OPNsense). Only turn this on if you know it does; the choice is logged."
								checked={acknowledge}
								onChange={(e) => setAcknowledge(e.target.checked)}
							/>
						) : null}
						{repin && !machine.running ? (
							<Banner kind="warn" title="The machine is not running">
								Start {machine.name} first: neod needs its current address to
								publish the name.
							</Banner>
						) : null}
					</>
				) : null}
				<div className="field">
					<span className="label" id="hn-who">
						Who can open it
					</span>
					<RadioCards
						name="hn-mode"
						value={mode}
						onValueChange={(v) => setMode(v as "access" | "public")}
						options={[
							{
								value: "access",
								title: "Cloudflare Access",
								desc: "Sign in with a Cloudflare login method; only the allowed e-mail addresses get in.",
								icon: "shield",
							},
							{
								value: "public",
								title: "Public",
								desc: "Anyone with the link. The app must handle its own login.",
								icon: "globe",
							},
						]}
					/>
				</div>
				{mode === "access" ? (
					<Field label="Allowed e-mail addresses" error={mailError}>
						{emails.length ? (
							<div className="dkr-mails">
								{emails.map((e) => (
									<span key={e} className="dkr-mail">
										{e}
										<button
											type="button"
											aria-label={`Remove ${e}`}
											onClick={() => setEmails(emails.filter((x) => x !== e))}
										>
											<Icon name="x" size="xs" />
										</button>
									</span>
								))}
							</div>
						) : null}
						<div className="input-group">
							<input
								className="control"
								type="email"
								value={mail}
								placeholder="name@example.org"
								aria-label="E-mail address"
								autoComplete="off"
								onChange={(e) => setMail(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										addMail();
									}
								}}
							/>
							<button type="button" className="btn" onClick={addMail}>
								Add
							</button>
						</div>
					</Field>
				) : null}
				{mode === "access" ? (
					<LoginMethodChoice
						idPrefix="hn-idps"
						status={status.data}
						query={providers}
						value={idpIds}
						onChange={setIdpIds}
					/>
				) : (
					<Banner kind="warn" title="This name is open to everyone">
						Anyone who knows the address can reach the app.
					</Banner>
				)}
				<div className="dkr-prev">
					{ready && pointsAt ? (
						<>
							<span className="dim">Preview</span>
							<code className="mono">
								https://{label}.{zone}
							</code>
							<Icon name="arrow-right" size="sm" />
							<code className="mono">{pointsAt}</code>
						</>
					) : (
						<span className="dim">
							Preview appears once the address is valid.
						</span>
					)}
				</div>
				{error ? (
					<Banner kind="error" title="Could not save">
						{error}
					</Banner>
				) : null}
			</form>
		</Dialog>
	);
}
