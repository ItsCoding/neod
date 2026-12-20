import {
	type CloudflareStatus,
	type IdentityProvider,
	type IdentityProviderList,
	identityProviderLabel,
} from "@neo/shared";
import type { UseQueryResult } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox, Radio } from "@/components/ui/fields";
import { idpName } from "@/features/docker/tunnel";
import { place } from "@/lib/words";
import { errorText } from "../format";

/** Where the owner adds a login method (text only: neo does not link into the dashboard). */
export const LOGIN_METHODS_PATH =
	"Zero Trust > Settings > Authentication > Login methods";

const READ_SCOPE =
	"Account > Access: Organizations, Identity Providers, and Groups: Read";

/** What every place that offers the choice says about the e-mail rule. */
export const EMAIL_CLAIM_HELP =
	"Whoever signs in must still be on the allowed e-mail list. For Microsoft Entra ID, Authentik (OpenID Connect or SAML) and other providers, the e-mail claim must be present and match an allowed address.";

type Providers = UseQueryResult<IdentityProviderList>;

/**
 * The live login methods as checkboxes. The names and types come from Cloudflare: they are shown as text only. A ticked id
 * that Cloudflare no longer lists stays visible (marked) so it can be unticked.
 */
export function ProviderChecklist({
	label,
	providers,
	selected,
	known,
	onChange,
	disabled,
}: {
	label: string;
	providers: readonly IdentityProvider[];
	selected: readonly string[];
	known: readonly IdentityProvider[] | null | undefined;
	onChange: (ids: string[]) => void;
	disabled?: boolean;
}) {
	const live = new Set(providers.map((p) => p.id));
	const gone = selected.filter((id) => !live.has(id));
	const toggle = (id: string, on: boolean) =>
		onChange(on ? [...selected, id] : selected.filter((x) => x !== id));
	return (
		<fieldset className="stack-8 set-idps" aria-label={label}>
			{providers.map((p) => (
				<Checkbox
					key={p.id}
					label={p.name}
					desc={identityProviderLabel(p.type)}
					checked={selected.includes(p.id)}
					disabled={disabled}
					onChange={(event) => toggle(p.id, event.target.checked)}
				/>
			))}
			{gone.map((id) => (
				<Checkbox
					key={id}
					label={idpName(id, known)}
					desc="No longer in Cloudflare. Untick it."
					checked
					disabled={disabled}
					onChange={() => toggle(id, false)}
				/>
			))}
		</fieldset>
	);
}

/**
 * The login methods Cloudflare offers right now, with refresh, and the states around them: loading, a token that cannot
 * read them, an account that has none, a ticked method that vanished.
 */
export function ProviderPicker({
	query,
	label,
	selected,
	known,
	onChange,
	disabled,
}: {
	query: Providers;
	label: string;
	selected: readonly string[];
	known: readonly IdentityProvider[] | null | undefined;
	onChange: (ids: string[]) => void;
	disabled?: boolean;
}) {
	const refresh = (
		<Button
			size="sm"
			icon="refresh"
			loading={query.isFetching}
			onClick={() => void query.refetch()}
		>
			Refresh
		</Button>
	);
	if (query.isPending)
		return (
			<p role="status" className="dim t12">
				Reading the login methods from Cloudflare…
			</p>
		);
	if (query.isError)
		return (
			<Banner
				kind="error"
				title="Could not read the login methods"
				action={refresh}
			>
				{`${errorText(query.error)} The API token needs “${READ_SCOPE}”.`}
			</Banner>
		);
	const providers = query.data.providers;
	const gone = selected.filter((id) => !providers.some((p) => p.id === id));
	return (
		<div className="stack-12">
			{providers.length === 0 ? (
				<Banner
					kind="info"
					title="This Cloudflare account has no login methods yet"
					action={refresh}
				>
					Add one in the Cloudflare dashboard under {LOGIN_METHODS_PATH} (for
					example Microsoft Entra ID, or OpenID Connect for Authentik), then
					refresh.
				</Banner>
			) : (
				<>
					{gone.length > 0 ? (
						<Banner kind="warn" title="A chosen login method is gone">
							{gone.map((id) => idpName(id, known)).join(", ")} no longer exists
							in Cloudflare Zero Trust. Untick it and choose another before
							saving.
						</Banner>
					) : null}
					<ProviderChecklist
						label={label}
						providers={providers}
						selected={selected}
						known={known}
						disabled={disabled}
						onChange={onChange}
					/>
					<div className="row g8">
						{refresh}
						<span className="dim t12">
							Shown as Cloudflare lists them; add more under{" "}
							{LOGIN_METHODS_PATH}.
						</span>
					</div>
				</>
			)}
		</div>
	);
}

/**
 * One name's login methods: follow the default list, or choose its own. `value` undefined = the default.
 */
export function LoginMethodChoice({
	idPrefix,
	status,
	query,
	value,
	onChange,
}: {
	idPrefix: string;
	status: CloudflareStatus | undefined;
	query: Providers;
	value: string[] | undefined;
	onChange: (ids: string[] | undefined) => void;
}) {
	const idps = status?.access?.idps;
	const defaults = idps
		? idps.defaultIds.map((id) => idpName(id, idps.known)).join(", ")
		: "";
	const own = value !== undefined;
	return (
		<div className="field">
			<span className="label" id={`${idPrefix}-label`}>
				Login methods
			</span>
			<div
				className="stack-8"
				role="radiogroup"
				aria-labelledby={`${idPrefix}-label`}
			>
				<Radio
					name={`${idPrefix}-mode`}
					label={defaults ? `Use the default (${defaults})` : "Use the default"}
					desc={
						idps && idps.defaultIds.length === 0 ? (
							<>
								No default is chosen yet. Choose one in{" "}
								<NavLink href="/settings/cloudflare">
									{place("Settings", "Cloudflare")}
								</NavLink>
								, or pick the methods for this name.
							</>
						) : undefined
					}
					checked={!own}
					onChange={() => onChange(undefined)}
				/>
				<Radio
					name={`${idPrefix}-mode`}
					label="Choose for this name"
					checked={own}
					onChange={() => onChange([...(idps?.defaultIds ?? [])])}
				/>
			</div>
			{own ? (
				<div className="mt8">
					<ProviderPicker
						query={query}
						label="Login methods for this name"
						selected={value}
						known={idps?.known}
						onChange={onChange}
					/>
				</div>
			) : null}
			<div className="help">{EMAIL_CLAIM_HELP}</div>
		</div>
	);
}
