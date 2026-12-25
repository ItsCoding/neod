import {
	GatewayLabel,
	INFRASTRUCTURE_HINT,
	MAX_WEB_ADDRESSES,
	type MachineDetail,
	type RouteCheck,
	type ServiceApp,
	type WebAddress,
	WebAddressSetInput,
	zoneOf,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { useSignInList } from "@/features/app-access/queries";
import { useWidening } from "@/features/app-access/widening";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { hostOf } from "@/features/docker/format";
import { refreshPublishing } from "@/features/docker/tunnel";
import { messageOf, useFeatureIds } from "@/features/machines/detail/queries";
import { webAddressListKey } from "@/features/machines/queries";
import {
	DesktopAccess,
	OpenInDesktop,
} from "@/features/services/DesktopAccess";
import { servicesKey, useServices } from "@/features/services/queries";
import { RefreshIconButton } from "@/features/services/RefreshIcon";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";

export const webAddressKey = (name: string) =>
	["machines", "webAddress", name] as const;

/**
 * The web addresses of a machine (2b.5): each one a name under the zone that the gateway proxies to a port of the machine,
 * with HTTPS. Shown in the Publishing tab with the features `gateway` and `machines.web-address`. Each address saves on its
 * own (a route is not a hardware setting): the route is the record, and a machine that later gets another address is shown
 * as a notice on that address, never followed.
 */
export function WebAddressBlock({ m }: { m: MachineDetail }) {
	const features = useFeatureIds().data ?? [];
	return features.includes("gateway") &&
		features.includes("machines.web-address") ? (
		<Block m={m} />
	) : null;
}

/** The route of one address: the desktop lists the machine's routes, and a label names exactly one of them. */
function routeIdOf(
	services: ServiceApp[] | undefined,
	machine: string,
	label: string,
): string | undefined {
	return services?.find(
		(s) =>
			s.owner.kind === "machine" &&
			s.owner.name === machine &&
			s.label === label,
	)?.routeId;
}

function Block({ m }: { m: MachineDetail }) {
	const queryClient = useQueryClient();
	const widening = useWidening();
	const addresses = useQuery({
		queryKey: webAddressKey(m.name),
		queryFn: () => trpcClient.machines.webAddress.get.query({ name: m.name }),
	});
	const gateway = useQuery({
		queryKey: ["network", "gateway", "status"],
		queryFn: () => trpcClient.network.gateway.status.query(),
	});
	const services = useServices();
	// with sign-in for apps, its list names the routes too, also where the desktop services are off
	const signIn = useSignInList();
	const signInRouteOf = (label: string) =>
		signIn?.addresses.find(
			(a) =>
				a.owner.kind === "machine" &&
				a.owner.uuid === m.id &&
				a.label === label,
		)?.id;
	const list = addresses.data ?? [];
	const names = gateway.data?.names ?? null;
	const zone = names ? zoneOf(names) : null;
	// closed (null), the add form ("new"), or the edit form of one address
	const [form, setForm] = useState<WebAddress | "new" | null>(null);
	const [checks, setChecks] = useState<Record<string, RouteCheck>>({});
	const [error, setError] = useState<string | null>(null);
	// the address whose removal waits for the owner's confirmation
	const [removing, setRemoving] = useState<WebAddress | null>(null);

	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: webAddressKey(m.name) }),
			queryClient.invalidateQueries({ queryKey: webAddressListKey }),
			// the public names are their own: only the names of this machine can change with its addresses
			refreshPublishing(queryClient, { machine: m.name }),
		]);

	/** Throws on failure: the confirm dialog stays open and shows it. */
	const remove = async (address: WebAddress) => {
		setError(null);
		// an address with the sign-in: the server says first what removing it opens, and asks the password
		await widening((extra) =>
			trpcClient.machines.webAddress.remove.mutate({
				...extra,
				name: m.name,
				slot: address.slot,
				opId: crypto.randomUUID(),
			}),
		);
		await refresh();
	};

	const verify = async (address: WebAddress) => {
		setError(null);
		try {
			const check = await trpcClient.machines.webAddress.verify.mutate({
				name: m.name,
				slot: address.slot,
			});
			setChecks((prior) => ({ ...prior, [address.slot]: check }));
		} catch (failure) {
			setError(messageOf(failure, "The check could not run."));
		}
	};

	if (gateway.data && !names)
		return (
			<div className="mch-web">
				<p className="help">
					<Icon name="info" size="sm" /> A web address needs the gateway.{" "}
					<NavLink href="/settings/names">Set it up in Settings</NavLink>.
				</p>
			</div>
		);

	return (
		<div className="mch-web">
			{error ? (
				<Banner kind="error" title="Not done">
					{error}
				</Banner>
			) : null}
			{list.length === 0 && form === null ? (
				<p className="mch-webroute">
					<Icon name="circle-dot" size="sm" /> Off. The machine is not published
					on the gateway.
				</p>
			) : null}
			{list.map((address) => {
				const routeId =
					routeIdOf(services.data, m.name, address.label) ??
					signInRouteOf(address.label);
				const check = checks[address.slot] ?? null;
				return (
					<div key={address.slot} className="mch-webrow">
						<div className="row g8 wrap-f">
							<span className="mono">{address.url}</span>
							<span className="dim mono">
								{address.scheme}:{address.port}
							</span>
							<span className="dim mono">{address.ip}</span>
							<Button size="sm" onClick={() => setForm(address)}>
								Edit
							</Button>
							<Button size="sm" onClick={() => void verify(address)}>
								Verify
							</Button>
							<a
								className="btn btn-ghost btn-sm"
								href={address.url}
								target="_blank"
								rel="noreferrer noopener"
							>
								Open
							</a>
							{routeId ? <OpenInDesktop routeId={routeId} /> : null}
							{routeId ? <RefreshIconButton routeId={routeId} /> : null}
							<Button size="sm" onClick={() => setRemoving(address)}>
								Remove
							</Button>
						</div>
						{address.ipMismatch ? (
							<Banner kind="warn" title="The address changed">
								{address.ipMismatch}
							</Banner>
						) : null}
						{routeId ? (
							<DesktopAccess routeId={routeId} scope="web address" />
						) : null}
						{check ? (
							<p className="help" role="status">
								<Icon
									name={
										check.upstream === "ok" &&
										check.certificate === "ok" &&
										(check.gateway.status ?? 599) < 500
											? "check"
											: "alert-triangle"
									}
									size="sm"
								/>{" "}
								{check.message}
							</p>
						) : null}
					</div>
				);
			})}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setRemoving(null);
					}}
					title={`Remove ${hostOf(removing.url)}?`}
					message={`${hostOf(removing.url)} stops working at once, and so does its desktop window. The machine's public addresses stay.${removing.auth === "login" ? " The guests you gave it lose it." : ""}`}
					confirmLabel="Remove address"
					danger
					onConfirm={() => remove(removing)}
				/>
			) : null}
			{form !== null ? (
				<WebAddressForm
					key={form === "new" ? "new" : form.slot}
					m={m}
					address={form === "new" ? null : form}
					zone={zone}
					onCancel={() => setForm(null)}
					onDone={async () => {
						setForm(null);
						setChecks({});
						await refresh();
					}}
				/>
			) : list.length < MAX_WEB_ADDRESSES ? (
				<div className="mt12">
					<Button size="sm" icon="plus" onClick={() => setForm("new")}>
						Add web address
					</Button>
				</div>
			) : (
				<p className="help">
					A machine can have at most {MAX_WEB_ADDRESSES} web addresses; remove
					one first.
				</p>
			)}
		</div>
	);
}

/**
 * One web address, added or edited. An edit names its route by the slot of the address; an add sends no slot and creates
 * one. Saving an address whose machine address changed pins the current address again ("Save again").
 */
function WebAddressForm({
	m,
	address,
	zone,
	onDone,
	onCancel,
}: {
	m: MachineDetail;
	address: WebAddress | null;
	zone: string | null;
	onDone: () => Promise<void>;
	onCancel: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const [label, setLabel] = useState(address?.label ?? "");
	const [port, setPort] = useState(address ? String(address.port) : "8080");
	const [scheme, setScheme] = useState<"http" | "https">(
		address?.scheme ?? "http",
	);
	const [tlsInsecure, setTlsInsecure] = useState(address?.tlsInsecure ?? false);
	// the owner's "this machine really is the router / a DNS server": offered once the server refused such an address
	const [acknowledge, setAcknowledge] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const running = m.state === "running" && m.ip !== null;
	const labelProblem =
		label !== ""
			? (GatewayLabel.safeParse(label).error?.issues[0]?.message ?? null)
			: null;
	const portNumber = Number(port);
	const portProblem =
		Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535
			? null
			: "Use a port from 1 to 65535.";
	const changed =
		address === null ||
		address.label !== label ||
		address.port !== portNumber ||
		address.scheme !== scheme ||
		address.tlsInsecure !== (scheme === "https" && tlsInsecure) ||
		address.ipMismatch !== null;
	const offerAcknowledge =
		acknowledge || (error?.includes(INFRASTRUCTURE_HINT) ?? false);
	useKeepMounted(
		address === null
			? label !== ""
			: label !== address.label ||
					portNumber !== address.port ||
					scheme !== address.scheme,
	);

	const save = async () => {
		const parsed = WebAddressSetInput.safeParse({
			name: m.name,
			...(address ? { slot: address.slot } : {}),
			label,
			port: portNumber,
			scheme,
			tlsInsecure: scheme === "https" && tlsInsecure,
			...(acknowledge ? { acknowledgeInfrastructure: true } : {}),
			opId: crypto.randomUUID(),
		});
		if (!parsed.success) {
			setError(
				label === ""
					? "Enter a name for the web address."
					: (parsed.error.issues[0]?.message ?? "That is not valid."),
			);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await retryAfterConfirm(() =>
				trpcClient.machines.webAddress.set.mutate(parsed.data),
			);
			await onDone();
		} catch (failure) {
			setError(messageOf(failure, "The web address could not be saved."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mch-webform">
			<div className="mch-webg">
				<Field
					label="Name"
					htmlFor="mch-web-name"
					error={labelProblem ?? undefined}
					help={
						zone && !labelProblem ? (
							<>
								One word, for example <span className="mono">app</span>; it
								becomes <span className="mono">app.{zone}</span>.
							</>
						) : undefined
					}
				>
					<Input
						id="mch-web-name"
						mono
						value={label}
						suffix={zone ? `.${zone}` : undefined}
						invalid={labelProblem !== null}
						placeholder="app"
						onChange={(e) => setLabel(e.target.value.toLowerCase())}
					/>
				</Field>
				<Field
					label="Port"
					htmlFor="mch-web-port"
					error={portProblem ?? undefined}
				>
					<Input
						id="mch-web-port"
						mono
						type="number"
						min={1}
						max={65535}
						value={port}
						invalid={portProblem !== null}
						placeholder="8080"
						onChange={(e) => setPort(e.target.value)}
					/>
				</Field>
			</div>
			<div className="mch-webg">
				<Field label="The machine speaks" htmlFor="mch-web-scheme">
					<Select
						id="mch-web-scheme"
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
			</div>
			{offerAcknowledge ? (
				<Switch
					label="This machine is that device"
					desc="It really is the router or a DNS server (Pi-hole, AdGuard Home, OPNsense). Only turn this on if you know it does; the choice is logged."
					checked={acknowledge}
					disabled={busy}
					onChange={(e) => setAcknowledge(e.target.checked)}
				/>
			) : null}
			{scheme === "https" ? (
				<Switch
					label="Accept a self-signed certificate"
					desc="Skips the check of the machine's own certificate. The connection from the gateway to the machine stays on your LAN."
					checked={tlsInsecure}
					onChange={(e) => setTlsInsecure(e.target.checked)}
				/>
			) : null}
			<p className="mch-webroute">
				<Icon name="globe" size="sm" />{" "}
				<span className="mono">
					https://{label || "…"}
					{zone ? `.${zone}` : ""}
				</span>{" "}
				<span className="mch-arrow">
					<Icon name="arrow-right" size="sm" />
				</span>{" "}
				{running ? (
					<span className="mono">
						{m.ip}:{port || "…"}
					</span>
				) : (
					<span>
						<span className="mono">{port || "…"}</span> on the machine's address
						once it runs
					</span>
				)}
			</p>
			{!running ? (
				<p className="help">
					<Icon name="info" size="sm" /> Start {m.name} to publish the address:
					the gateway needs the machine's current IP.
				</p>
			) : null}
			{error ? (
				<Banner kind="error" title="Not done">
					{error}
				</Banner>
			) : null}
			<div className="row g8 mt12">
				<Button
					size="sm"
					variant="primary"
					disabled={
						busy ||
						!running ||
						!changed ||
						labelProblem !== null ||
						portProblem !== null ||
						label === ""
					}
					onClick={() => void save()}
				>
					{address
						? address.ipMismatch
							? "Save again"
							: "Save"
						: "Add web address"}
				</Button>
				<Button size="sm" disabled={busy} onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}
