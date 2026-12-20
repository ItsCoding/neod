import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

/**
 * Confirms the public wildcard fallback. It says what becomes public (one DNS record with a private address, no names) and
 * what it does not do. Turning it off explains that the record is deleted and the LAN DNS comes back.
 */
export function PublicWildcardDialog({
	enabling,
	zone,
	lanIp,
	onConfirm,
	onClose,
}: {
	enabling: boolean;
	zone: string;
	lanIp: string | null;
	onConfirm: () => Promise<void>;
	onClose: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const confirm = async () => {
		setBusy(true);
		try {
			await onConfirm();
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={
				enabling ? "Publish a wildcard record?" : "Delete the public wildcard?"
			}
			icon="globe"
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={busy}
						onClick={() => void confirm()}
					>
						{enabling ? "Publish the record" : "Delete the record"}
					</Button>
				</>
			}
		>
			{enabling ? (
				<>
					<p>
						neod creates one public DNS record at Cloudflare:{" "}
						<code className="mono">*.{zone}</code> pointing at{" "}
						<code className="mono">{lanIp ?? "your LAN address"}</code>. It is
						not proxied.
					</p>
					<Banner kind="info" title="What becomes public">
						Only a private address, which nobody outside your network can reach.
						No names are published: every name under {zone} gets the same
						answer. Anyone can see that the record exists.
					</Banner>
					<p>
						Devices then find the names through public DNS, also those with
						Android Private DNS or browser DNS-over-HTTPS. The LAN DNS server is
						switched off while the record exists, and the names cannot be
						changed.
					</p>
					<p className="muted t13">
						Some routers drop public answers with a private address (DNS rebind
						protection). If the names do not resolve, add an exception for{" "}
						{zone} there.
					</p>
				</>
			) : (
				<p>
					neod deletes the record <code className="mono">*.{zone}</code> at
					Cloudflare. If the LAN DNS was on before, it starts again.
				</p>
			)}
		</Dialog>
	);
}
