import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { TokenKinds } from "@/features/settings/cloudflare/TokenKinds";
import { TokenField } from "@/features/settings/network/TokenField";
import { useNamesForm } from "@/features/settings/network/useNamesForm";

/**
 * Setup step "Names and certificate", shown after the password when the gateway is built. The owner is signed in by now.
 * Skipping leaves the panel on plain HTTP (with a warning) until Settings > Names & DNS is filled in.
 */
export function NamesStep({
	onDone,
}: {
	onDone: (panelUrl: string | null) => void;
}) {
	const form = useNamesForm();
	const [skip, setSkip] = useState(false);

	const save = async () => {
		const status = await form.save();
		if (status) onDone(status.panelUrl);
	};

	return (
		<div className="flex flex-col gap-4">
			<p className="text-sm text-fg-2">
				Private names are built from these parts. They exist only inside your
				networks and are never published in public DNS.
			</p>
			<Field
				label="Base domain"
				htmlFor="names-base"
				help="The domain you own on Cloudflare."
			>
				<Input
					id="names-base"
					mono
					placeholder="example.org"
					value={form.base}
					disabled={skip}
					onChange={(event) => form.setBase(event.target.value)}
				/>
			</Field>
			<Field
				label="Internal sub-domain"
				htmlFor="names-sub"
				help={`Names look like jelly.${form.sub.trim() || "lab"}.${form.base.trim() || "example.org"}`}
			>
				<Input
					id="names-sub"
					mono
					value={form.sub}
					disabled={skip}
					onChange={(event) => form.setSub(event.target.value)}
				/>
			</Field>
			<Field
				label="Cloudflare API token"
				htmlFor="names-token"
				help={
					<>
						Used only for the Let’s Encrypt DNS challenge. Needs Zone:Zone:Read
						and Zone:DNS:Edit on the base domain. Create <TokenKinds />.
					</>
				}
			>
				<TokenField
					id="names-token"
					value={form.token}
					onChange={form.setToken}
					check={form.check}
					onCheck={() => void form.test()}
					disabled={skip}
				/>
			</Field>
			<label className="flex items-start gap-2 text-sm">
				<input
					type="checkbox"
					checked={skip}
					onChange={(event) => setSkip(event.target.checked)}
				/>
				<span>
					Set up later in Settings &gt; Names &amp; DNS
					<span className="block text-fg-3">
						The panel stays on plain HTTP until then.
					</span>
				</span>
			</label>
			{skip ? (
				<Banner kind="warn" title="Plain HTTP, no certificate">
					Browsers mark the panel as not secure and the sign-in is not
					encrypted. Fix this in Settings &gt; Names &amp; DNS.
				</Banner>
			) : null}
			{form.error ? (
				<p role="alert" className="text-sm text-bad">
					{form.error}
				</p>
			) : null}
			{skip ? (
				<Button variant="primary" block onClick={() => onDone(null)}>
					Continue without names
				</Button>
			) : (
				<Button
					variant="primary"
					block
					loading={form.saving}
					disabled={form.saving || form.token === ""}
					onClick={() => void save()}
				>
					Set up names and certificate
				</Button>
			)}
		</div>
	);
}
