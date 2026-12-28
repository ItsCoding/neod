import {
	Activity,
	AlertCircle,
	AlertTriangle,
	Archive,
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	ArrowUpDown,
	ArrowUpRight,
	AtSign,
	Ban,
	Bell,
	Book,
	Box,
	// Memory
	Brain,
	Calendar,
	Camera,
	ChartPie,
	Check,
	CheckCircle,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronsUpDown,
	ChevronUp,
	Circle,
	CircleDot,
	Clipboard,
	Clock,
	Cloud,
	CodeXml,
	Command,
	Container,
	Copy,
	Cpu,
	Database,
	Diamond,
	Disc,
	Download,
	Eject,
	ExternalLink,
	Eye,
	EyeOff,
	FileDiff,
	FileText,
	Fingerprint,
	Folder,
	Gauge,
	GitBranch,
	GitCommitHorizontal,
	Globe,
	Grid2x2 as Grid,
	GripVertical,
	HardDrive,
	Hash,
	History,
	Hourglass,
	House,
	Image,
	Inbox,
	Info,
	Keyboard,
	KeyRound,
	Laptop,
	Layers,
	LayoutDashboard,
	Link,
	List,
	ListFilter,
	ListTodo,
	Loader,
	Lock,
	LockOpen,
	LogOut,
	Maximize,
	MemoryStick,
	MessageSquare,
	Minimize,
	Minus,
	Monitor,
	MonitorSmartphone,
	Moon,
	MoreHorizontal,
	MoreVertical,
	MoveDiagonal2,
	MoveHorizontal,
	Network,
	NotebookText,
	Package,
	PanelLeft,
	Paperclip,
	Pause,
	Pencil,
	Pin,
	Play,
	Plug,
	Plus,
	Power,
	QrCode,
	RefreshCw,
	Repeat,
	Rocket,
	RotateCw,
	Search,
	SearchX,
	Send,
	Server,
	Settings,
	Share2,
	Shield,
	ShieldAlert,
	ShieldCheck,
	SlidersHorizontal,
	Smartphone,
	Sparkles,
	Square,
	SquareKanban,
	Star,
	Sun,
	Table,
	Tag,
	Terminal,
	Trash2,
	Type,
	Undo2,
	Upload,
	Usb,
	User,
	UserPlus,
	Users,
	Video,
	Waypoints,
	Wifi,
	Wrench,
	X,
	XCircle,
	Zap,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { cn } from "@/lib/utils";

/*
 * One icon per concept (v1 polish, rule 1). The map the sidebars follow; a new row picks its icon from here:
 *
 *   concept                         icon                 not
 *   Network app, network segments   network              NAS shares, Docker networks
 *   Tailscale                       network              wifi
 *   NAS shares                      hard-drive           network
 *   Mounts                          plug                 server
 *   Docker networks                 share-2              network
 *   Settings > Names & DNS          globe                network
 *   Network devices                 monitor-smartphone
 *   Traffic / Activity              activity
 *   Speed                           gauge
 *   Automation, schedules           clock
 *   Connectivity (checks)           globe                (the Web apps use their own tiles)
 *   SSH keys and API tokens         key
 *   Machine (VM)                    monitor              VM reserve (memory)
 *   VM reserve                      memory               monitor
 *   Stack                           layers
 *   Container                       container
 *   Image                           package
 *   Volume                          database
 *   Host, System, backup target     server
 *   A second box (Settings > Boxes)  box                  server
 *   Overview                        dashboard
 *   Processes                       list
 *   Hardware                        cpu
 *   Disk space                      pie-chart            layers
 *   Vulnerabilities                 shield-alert
 *   Changelogs, notes pages         file-text
 *   Auto-update                     refresh
 *   Terminal session                terminal
 *   Assistant chat                  message-square
 *   Wake a device                   power
 *   History                         history, inbox (Drop)
 */

// click dummy icon name -> lucide equivalent (the dummy set is lucide-style, so every name used by
// the design system has one). Add more names here as pages need them.
const ICONS = {
	archive: Archive,
	at: AtSign,
	box: Box,
	"arrow-right": ArrowRight,
	cloud: Cloud,
	container: Container,
	database: Database,
	"external-link": ExternalLink,
	globe: Globe,
	hash: Hash,
	link: Link,
	lock: Lock,
	unlock: LockOpen,
	package: Package,
	"panel-left": PanelLeft,
	edit: Pencil,
	plug: Plug,
	refresh: RefreshCw,
	rocket: Rocket,
	server: Server,
	"shield-check": ShieldCheck,
	sliders: SlidersHorizontal,
	stop: Square,
	tag: Tag,
	tunnel: Waypoints,
	wrench: Wrench,
	"alert-circle": AlertCircle,
	"alert-triangle": AlertTriangle,
	"arrow-down": ArrowDown,
	"arrow-left": ArrowLeft,
	"arrow-up": ArrowUp,
	"arrow-up-right": ArrowUpRight,
	"arrows-up-down": ArrowUpDown,
	camera: Camera,
	check: Check,
	"check-circle": CheckCircle,
	"chevron-down": ChevronDown,
	"chevron-left": ChevronLeft,
	"chevron-right": ChevronRight,
	"chevrons-up-down": ChevronsUpDown,
	code: CodeXml,
	command: Command,
	copy: Copy,
	cpu: Cpu,
	dashboard: LayoutDashboard,
	download: Download,
	eject: Eject,
	eye: Eye,
	"eye-off": EyeOff,
	"file-text": FileText,
	fingerprint: Fingerprint,
	users: Users,
	"user-plus": UserPlus,
	ban: Ban,
	folder: Folder,
	git: GitBranch,
	grid: Grid,
	"hard-drive": HardDrive,
	inbox: Inbox,
	info: Info,
	key: KeyRound,
	keyboard: Keyboard,
	home: House,
	usb: Usb,
	cd: Disc,
	circle: Circle,
	clock: Clock,
	pause: Pause,
	pin: Pin,
	play: Play,
	power: Power,
	"qr-code": QrCode,
	layers: Layers,
	list: List,
	loader: Loader,
	"log-out": LogOut,
	memory: MemoryStick,
	minus: Minus,
	monitor: Monitor,
	moon: Moon,
	"move-horizontal": MoveHorizontal,
	"more-horizontal": MoreHorizontal,
	"more-vertical": MoreVertical,
	grip: GripVertical,
	network: Network,
	activity: Activity,
	notebook: NotebookText,
	plus: Plus,
	restart: RotateCw,
	search: Search,
	settings: Settings,
	shield: Shield,
	sun: Sun,
	terminal: Terminal,
	trash: Trash2,
	undo: Undo2,
	clipboard: Clipboard,
	"circle-dot": CircleDot,
	"git-commit": GitCommitHorizontal,
	maximize: Maximize,
	"move-diagonal": MoveDiagonal2,
	minimize: Minimize,
	send: Send,
	smartphone: Smartphone,
	sparkles: Sparkles,
	upload: Upload,
	x: X,
	"x-circle": XCircle,
	zap: Zap,
	gauge: Gauge,
	history: History,
	hourglass: Hourglass,
	"message-square": MessageSquare,
	"monitor-smartphone": MonitorSmartphone,
	"pie-chart": ChartPie,
	"share-2": Share2,
	"shield-alert": ShieldAlert,
	wifi: Wifi,
	brain: Brain,
	"chevron-up": ChevronUp,
	"file-diff": FileDiff,
	laptop: Laptop,
	"search-x": SearchX,
	diamond: Diamond,
	user: User,
	star: Star,
	calendar: Calendar,
	bell: Bell,
	repeat: Repeat,
	filter: ListFilter,
	paperclip: Paperclip,
	table: Table,
	"list-todo": ListTodo,
	kanban: SquareKanban,
	book: Book,
	type: Type,
	image: Image,
	video: Video,
} satisfies Record<string, ComponentType<SVGProps<SVGSVGElement>>>;

export type IconName = keyof typeof ICONS;
/** Every icon of the set (the app icon picker offers them). */
export const ICON_NAMES = Object.keys(ICONS) as IconName[];
export type IconSize = "xs" | "sm" | "lg" | "xl";

/** Decorative icon (`.i` from the design system). Pass `label` to make it meaningful. */
export function Icon({
	name,
	size,
	className,
	spin,
	label,
}: {
	name: IconName;
	size?: IconSize;
	className?: string;
	spin?: boolean;
	label?: string;
}) {
	const Glyph = ICONS[name];
	return (
		<Glyph
			className={cn("i", size && `i-${size}`, spin && "spin", className)}
			aria-hidden={label ? undefined : true}
			aria-label={label}
			role={label ? "img" : undefined}
		/>
	);
}
