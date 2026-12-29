/**
 * What a screen says about itself (native UI spec 7.5): its title, subtitle and actions, declared once with `useScreen`.
 * Desktop: the window's title bar shows them (`ScreenTitleBar`). The phone's navigation bar reads the same state.
 * A page outside a provider (the classic layout, component tests) calls `useScreen` and nothing happens.
 */
import clsx from "clsx";
import {
	createContext,
	type MouseEvent,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { composeTitle } from "@/features/desktop/compose-title";

export type ScreenAction = {
	id: string;
	label: string;
	icon?: IconName;
	href?: string;
	onSelect?: () => void;
	primary?: boolean;
	disabled?: boolean;
	/** A number on the icon (what is open, "?" when that is not known), in the phone's navigation bar. The label says it in words. */
	count?: number | "?";
};

export type ScreenOptions = {
	title: string;
	subtitle?: string;
	actions?: ScreenAction[];
	/** Desktop: replaces the title in the title bar (Terminal session tabs, Browser tabs). */
	titleBar?: ReactNode;
	/** Phone: a screen opened inside a page, without an address of its own, says how to get back to where it came from. */
	back?: { label: string; onBack(): void };
};

/** What the chrome renders: the options of the screen on top, and the `go` of the router the screen lives in. */
export type ScreenState = {
	options: ScreenOptions;
	go(href: string): void;
	/** Runs the latest `onSelect` of an action, whatever render registered it. */
	select(id: string): void;
	/** Runs the latest `back` of the screen. */
	back(): void;
};

type Setter = {
	register(
		owner: symbol,
		options: ScreenOptions,
		go: (href: string) => void,
	): void;
	release(owner: symbol): void;
};

const StateContext = createContext<ScreenState | null>(null);
const SetterContext = createContext<Setter | null>(null);

/** The same content: equal title, subtitle, titleBar and actions (their handlers do not count: `select` reads the latest). */
function sameOptions(a: ScreenOptions, b: ScreenOptions): boolean {
	if (
		a.title !== b.title ||
		a.subtitle !== b.subtitle ||
		a.titleBar !== b.titleBar ||
		a.back?.label !== b.back?.label
	) {
		return false;
	}
	const x = a.actions ?? [];
	const y = b.actions ?? [];
	return (
		x.length === y.length &&
		x.every((one, i) => {
			const other = y[i];
			return (
				other !== undefined &&
				one.id === other.id &&
				one.label === other.label &&
				one.icon === other.icon &&
				one.href === other.href &&
				one.primary === other.primary &&
				one.disabled === other.disabled &&
				one.count === other.count
			);
		})
	);
}

/** One per window (desktop) or phone app. Holds the latest screen's options for the bars that show them. */
export function ScreenChromeProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState<ScreenState | null>(null);
	const owner = useRef<symbol | null>(null);
	const latest = useRef<ScreenOptions | null>(null);

	const setter = useMemo<Setter>(
		() => ({
			register(token, options, go) {
				owner.current = token;
				const previous = latest.current;
				latest.current = options;
				setState((current) => {
					// Same content: keep the state object, so the bars do not re-render for a page that re-rendered.
					if (current && previous && sameOptions(previous, options)) {
						return current.go === go ? current : { ...current, go };
					}
					return {
						options,
						go,
						select: (id) => {
							latest.current?.actions?.find((a) => a.id === id)?.onSelect?.();
						},
						back: () => latest.current?.back?.onBack(),
					};
				});
			},
			release(token) {
				if (owner.current !== token) return;
				owner.current = null;
				latest.current = null;
				setState(null);
			},
		}),
		[],
	);

	return (
		<SetterContext.Provider value={setter}>
			<StateContext.Provider value={state}>{children}</StateContext.Provider>
		</SetterContext.Provider>
	);
}

/** The screen the chrome shows, or null when no page declared one (or outside a provider). */
export function useScreenState(): ScreenState | null {
	return useContext(StateContext);
}

/** Declares this screen's title, subtitle and actions while the page is mounted. `null` declares nothing. */
export function useScreen(options: ScreenOptions | null): void {
	const setter = useContext(SetterContext);
	const go = useGo();
	const token = useRef(Symbol("screen"));
	useEffect(() => {
		if (!setter || !options) return;
		setter.register(token.current, options, go);
	});
	useEffect(() => {
		if (!setter) return;
		const owned = token.current;
		return () => setter.release(owned);
	}, [setter]);
	// A page that stops declaring (null) gives the title bar back.
	const declares = options !== null;
	useEffect(() => {
		if (!setter || declares) return;
		setter.release(token.current);
	}, [setter, declares]);
}

function ActionButton({
	action,
	state,
}: {
	action: ScreenAction;
	state: ScreenState;
}) {
	const click = (event: MouseEvent<HTMLElement>) => {
		if (action.disabled) {
			event.preventDefault();
			return;
		}
		if (action.href !== undefined) {
			if (event.defaultPrevented || !isPlainClick(event)) return;
			event.preventDefault();
			state.go(action.href);
			return;
		}
		state.select(action.id);
	};
	if (action.primary) {
		return action.href !== undefined && !action.disabled ? (
			<Button variant="primary" size="sm" icon={action.icon} asChild>
				<a href={action.href} onClick={click}>
					{action.label}
				</a>
			</Button>
		) : (
			<Button
				variant="primary"
				size="sm"
				icon={action.icon}
				disabled={action.disabled}
				onClick={click}
			>
				{action.label}
			</Button>
		);
	}
	const icon = <Icon name={action.icon ?? "more-horizontal"} />;
	return (
		<Tip text={action.label}>
			{action.href !== undefined && !action.disabled ? (
				<a
					className="wm-btn"
					href={action.href}
					aria-label={action.label}
					onClick={click}
				>
					{icon}
				</a>
			) : (
				<button
					type="button"
					className="wm-btn"
					aria-label={action.label}
					disabled={action.disabled}
					onClick={click}
				>
					{icon}
				</button>
			)}
		</Tip>
	);
}

/**
 * The window title bar's middle and right: the screen's title (or the window's own while no page declared one), the app's
 * own title-bar content when it has some, and the screen's actions. `fallback` is the window title with its icon.
 */
export function ScreenTitleBar({
	titleId,
	fallback,
	appTitle,
	windowTitle,
}: {
	titleId: string;
	fallback: ReactNode;
	/** The page app's name: the screen's title follows it ("Settings — Security & keys"). Absent for a web app. */
	appTitle?: string | undefined;
	/**
	 * The window's own title, "App — Page" made from the address it is on. A screen that only names its app (the Settings
	 * window keeps "Settings" and heads the page itself) gets this one, so the title bar still says which page is open.
	 */
	windowTitle?: string | undefined;
}) {
	const state = useContext(StateContext);
	const options = state?.options;
	const hasTitleBar = options?.titleBar !== undefined;
	return (
		<>
			<span id={titleId} className={clsx("wm-title", hasTitleBar && "sr-only")}>
				{options
					? appTitle
						? options.title === appTitle && windowTitle
							? windowTitle
							: composeTitle(appTitle, options.title)
						: options.title
					: fallback}
			</span>
			{hasTitleBar ? (
				<div className="wm-titlebar">{options?.titleBar}</div>
			) : null}
			{state?.options.actions?.length ? (
				<div className="wm-screen-acts">
					{state.options.actions.map((action) => (
						<ActionButton key={action.id} action={action} state={state} />
					))}
				</div>
			) : null}
		</>
	);
}

/** What choosing an action does: a link goes there through the screen's router, anything else runs its `onSelect`. */
export function runScreenAction(
	state: ScreenState,
	action: ScreenAction,
): void {
	if (action.disabled) return;
	if (action.href !== undefined) state.go(action.href);
	else state.select(action.id);
}

/** For the phone's navigation bar: the same state, read by whoever draws it. */
export function useScreenSelect(): (id: string) => void {
	const state = useContext(StateContext);
	return useCallback((id: string) => state?.select(id), [state]);
}
