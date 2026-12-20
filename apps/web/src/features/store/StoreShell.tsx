import { type ReactNode, useRef } from "react";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { storeNav } from "./app-nav";
import { useStorePlace } from "./return-place";
import { SearchField } from "./SearchField";
import "./store.css";

export type StoreSection = "discover" | "all" | "installed";

/**
 * The frame of every store page. A wide window has the sidebar (search, lists, categories); the phone and a narrow window get
 * the search field and the section tabs here.
 */
export function StoreShell({
	current,
	list,
	children,
}: {
	current: StoreSection;
	/** A list of apps, by its address and name: an app's page leads back to it. */
	list?: { href: string; title: string };
	children: ReactNode;
}) {
	const host = useAppHost();
	useScreen(host ? { title: "App Store" } : null);
	const sidebar = host?.kind === "window" && host.wide;
	const page = useRef<HTMLDivElement>(null);
	useStorePlace(page, list?.href, list?.title);
	return (
		<div className="sto" ref={page}>
			{sidebar ? null : <SearchField />}
			{sidebar || host?.kind === "phone" ? null : (
				<RootTabs nav={storeNav} current={current} />
			)}
			{children}
		</div>
	);
}
