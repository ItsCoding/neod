import type { ComposeCheck } from "@neo/shared";
import { type ReactNode, useEffect, useState } from "react";
import { BoxNote } from "@/components/BoxNote";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import {
	Field,
	Input,
	RadioCards,
	Select,
	Switch,
} from "@/components/ui/fields";
import { useDockerFeatures } from "@/features/docker/queries";
import { serviceTargets, targetValue } from "@/features/docker/targets";
import { useTunnelStatus } from "@/features/docker/tunnel";
import type { BoxDirect } from "@/features/docker/wizard/direct";
import type { WizardState } from "@/features/docker/wizard/state";

/** The step for a stack on another box: there is no web address there yet, only one port on the box's LAN address. */
function BoxPublishingStep({
	box,
	direct,
	checking,
	error,
	checkAgain,
	patch,
}: {
	box: { name: string; address: string };
	direct: BoxDirect;
	/** The file has not been checked for that box yet: its ports are not known. */
	checking: boolean;
	/** It could not be checked at all. */
	error: string | null;
	checkAgain: ReactNode;
	patch: (p: Partial<WizardState["direct"]>) => void;
}) {
	return (
		<>
			<div className="dkr-sec">
				<h2>Publishing</h2>
			</div>
			<BoxNote>
				Web addresses for apps on {box.name} come in a later version. The app is
				reached on its direct port.
			</BoxNote>
			{direct.options.length === 0 ? (
				error ? (
					<Banner
						kind="warn"
						title="The compose file was not checked"
						action={checkAgain}
					>
						{error}
					</Banner>
				) : checking ? (
					<p className="dim">Checking the compose file…</p>
				) : (
					<Banner kind="info" title="No ports found">
						No service in the compose file names a port, so nothing can reach
						the app. Add a ports or expose entry to a service.
					</Banner>
				)
			) : (
				<div className="dkr-panel stack-16 dkr-narrow">
					<Switch
						label="Direct port access"
						desc={`Opens one port on ${box.name}'s LAN address only.${direct.why ? ` ${direct.why}` : ""}`}
						checked={direct.on}
						onChange={(e) => patch({ on: e.target.checked })}
					/>
					{direct.on ? (
						<>
							<Field label="Service" htmlFor="direct-target">
								<Select
									id="direct-target"
									value={direct.target}
									options={direct.options}
									onChange={(e) => patch({ target: e.target.value })}
								/>
							</Field>
							<Field
								label={`Port on ${box.name}`}
								htmlFor="direct-port"
								error={direct.error ?? undefined}
							>
								<Input
									id="direct-port"
									mono
									inputMode="numeric"
									value={direct.port}
									invalid={direct.error !== null}
									onChange={(e) => patch({ port: e.target.value.trim() })}
								/>
							</Field>
							{direct.value ? (
								<div className="dkr-prev">
									<span className="dim">Address</span>
									<code className="mono">
										http://{box.address}:{direct.value.hostPort}
									</code>
								</div>
							) : null}
						</>
					) : (
						<p className="help">
							Without it nothing reaches this app. You can turn it on later on
							the stack's Publishing tab.
						</p>
					)}
				</div>
			)}
		</>
	);
}

/** Step 4: keep the stack private (internal address through the gateway) or publish it through the tunnel. */
export function StepPublishing({
	box,
	direct,
	checkError,
	checkAgain,
	s,
	patch,
	check,
	suggestion,
	taken,
}: {
	/** The other box it is made on: no web address can be chosen for it, only its direct port. */
	box?: { name: string; address: string } | undefined;
	direct?: BoxDirect | undefined;
	/** Why the file could not be checked, when it could not. */
	checkError?: string | null | undefined;
	/** The button that asks for the check once more. */
	checkAgain?: ReactNode;
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	check: ComposeCheck | null;
	suggestion: string;
	taken: string[];
}) {
	const features = useDockerFeatures();
	const tunnel = useTunnelStatus(features.tunnel);
	const targets = serviceTargets(check?.services ?? []);
	const zones = tunnel.data?.zones ?? [];
	const [mail, setMail] = useState("");
	const [mailError, setMailError] = useState<string>();

	// Defaults once the data they depend on is there: first service/port, first zone, a label from the name.
	// biome-ignore lint/correctness/useExhaustiveDependencies: patch changes every render
	useEffect(() => {
		const first = targets[0] ? targetValue(targets[0]) : "";
		const next: Partial<WizardState> = {};
		if (!s.internal.target && first)
			next.internal = { ...s.internal, target: first };
		if (!s.pub.target && first)
			next.pub = { ...(next.pub ?? s.pub), target: first };
		if (!s.pub.zone && zones[0])
			next.pub = { ...(next.pub ?? s.pub), zone: zones[0] };
		if (!s.pub.label && (s.name || suggestion))
			next.pub = { ...(next.pub ?? s.pub), label: s.name || suggestion };
		if (Object.keys(next).length) patch(next);
	}, [targets.length, zones.length, s.name, suggestion]);

	const host = `${s.pub.label}.${s.pub.zone}`;
	const isTaken = taken.includes(host);
	const options = targets.map((t) => ({
		value: targetValue(t),
		label: `${t.service} : ${t.port}`,
	}));
	const addMail = () => {
		const value = mail.trim();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
			setMailError("Enter a valid e-mail address.");
			return;
		}
		setMailError(undefined);
		if (!s.pub.emails.includes(value))
			patch({ pub: { ...s.pub, emails: [...s.pub.emails, value] } });
		setMail("");
	};

	if (box && direct)
		return (
			<BoxPublishingStep
				box={box}
				direct={direct}
				checking={check === null && !checkError}
				error={check === null ? (checkError ?? null) : null}
				checkAgain={checkAgain}
				patch={(p) => patch({ direct: { ...s.direct, ...p } })}
			/>
		);

	return (
		<>
			<div className="dkr-sec">
				<h2>
					Publishing <span className="opt-t">optional</span>
				</h2>
				<p className="dkr-sec-d">
					Choose how the stack is reached. You can change this later from the
					stack's Publishing tab.
				</p>
			</div>
			<RadioCards
				name="publish"
				value={s.publish ? "yes" : "no"}
				onValueChange={(v) => patch({ publish: v === "yes" })}
				options={[
					{
						value: "no",
						title: "Keep it private",
						desc: "Reachable by name on Tailscale and the LAN only.",
						icon: "network",
					},
					...(features.tunnel
						? [
								{
									value: "yes",
									title: "Publish via Cloudflare Tunnel",
									desc: "Adds a public address. No ports are opened on your router.",
									icon: "tunnel" as const,
								},
							]
						: []),
				]}
			/>
			{!s.publish ? (
				<div className="dkr-panel stack-16 dkr-narrow">
					<Switch
						label="Reachable by name on the private network"
						desc={
							options.length
								? `Devices on Tailscale and the LAN open https://${s.name || suggestion || "<name>"}.lab.<your domain>. The gateway forwards it to the container; no host port is published.`
								: "No service in the compose file listens on a port, so there is nothing to route to."
						}
						checked={s.internal.on && options.length > 0}
						disabled={options.length === 0}
						onChange={(e) =>
							patch({ internal: { ...s.internal, on: e.target.checked } })
						}
					/>
					{s.internal.on && options.length > 0 ? (
						<Field label="Service" htmlFor="internal-target">
							<Select
								id="internal-target"
								value={s.internal.target}
								options={options}
								onChange={(e) =>
									patch({ internal: { ...s.internal, target: e.target.value } })
								}
							/>
						</Field>
					) : null}
				</div>
			) : (
				<div className="dkr-panel stack-16">
					{options.length ? (
						<>
							<Field
								label="Hostname"
								htmlFor="pub-label"
								error={
									isTaken
										? `${host} is already routed to another stack.`
										: undefined
								}
							>
								<div className="dkr-hostrow">
									<div className="grow">
										<Input
											id="pub-label"
											mono
											value={s.pub.label}
											invalid={isTaken}
											aria-label="Subdomain"
											onChange={(e) =>
												patch({
													pub: {
														...s.pub,
														label: e.target.value.toLowerCase(),
													},
												})
											}
										/>
									</div>
									<span className="dim">.</span>
									<div className="dkr-zone">
										<Select
											aria-label="Zone"
											value={s.pub.zone}
											options={zones.length ? zones : [""]}
											onChange={(e) =>
												patch({ pub: { ...s.pub, zone: e.target.value } })
											}
										/>
									</div>
								</div>
							</Field>
							<Field label="Service" htmlFor="pub-target">
								<Select
									id="pub-target"
									value={s.pub.target}
									options={options}
									onChange={(e) =>
										patch({ pub: { ...s.pub, target: e.target.value } })
									}
								/>
							</Field>
							<div className="field">
								<span className="label">Who can open it</span>
								<RadioCards
									name="pub-mode"
									value={s.pub.access}
									onValueChange={(v) =>
										patch({
											pub: { ...s.pub, access: v as "access" | "public" },
										})
									}
									options={[
										{
											value: "access",
											title: "Cloudflare Access",
											desc: "A Cloudflare login method, only for allowed e-mails.",
											icon: "shield",
										},
										{
											value: "public",
											title: "Public",
											desc: "Anyone with the link.",
											icon: "globe",
										},
									]}
								/>
							</div>
							{s.pub.access === "access" ? (
								<Field label="Allowed e-mail addresses" error={mailError}>
									{s.pub.emails.length ? (
										<div className="dkr-mails">
											{s.pub.emails.map((e) => (
												<span key={e} className="dkr-mail">
													{e}
													<button
														type="button"
														aria-label={`Remove ${e}`}
														onClick={() =>
															patch({
																pub: {
																	...s.pub,
																	emails: s.pub.emails.filter((x) => x !== e),
																},
															})
														}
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
							<div className="dkr-prev">
								<span className="dim">Preview</span>
								<code className="mono">https://{host}</code>
								<Icon name="arrow-right" size="sm" />
								<code className="mono">{s.pub.target || "-"}</code>
							</div>
						</>
					) : (
						<Banner kind="info" title="No ports found">
							The tunnel connects to a port a service listens on. Add a ports or
							expose entry to a service in your compose file, then come back.
						</Banner>
					)}
				</div>
			)}
		</>
	);
}
