import { ChevronRight, File, FolderClosed, FolderOpen, FolderTree, List, Loader2, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Candidates, ContractInfo, Deployment, KeyCheck, KeyKind, OutStatus, PendingDeploy, Price, Session, Settings, Verifier, VerifyJob } from "./api.ts";
import { api, hasToken } from "./api.ts";
import { DeployView, fillDraft } from "./components/DeployView.tsx";
import { forgetDetails } from "./components/ContractDialog.tsx";
import { Deployments } from "./components/Deployments.tsx";
import { Selectors } from "./components/Selectors.tsx";
import { PlanView } from "./components/PlanView.tsx";
import { QuenchIcon } from "./components/QuenchIcon.tsx";
import type { Tab } from "./components/Header.tsx";
import { Header } from "./components/Header.tsx";
import { OutBanner } from "./components/OutBanner.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { ContractIcon } from "./components/common.tsx";
import { Badge } from "./components/ui/badge.tsx";
import { Button } from "./components/ui/button.tsx";
import { Input } from "./components/ui/input.tsx";
import type { AppCtx } from "./context.ts";
import { AppContext, useApp } from "./context.ts";
import { useHeartbeat } from "./hooks/useHeartbeat.ts";
import { storage } from "./lib/storage.ts";
import { cn } from "./lib/utils.ts";
import { addDevWallet, discover, setCodeCheck } from "./wallet.ts";

type Category = ContractInfo["category"];
const CATS: Category[] = ["src", "lib", "test", "script", "other"];

/** Before the app is up (or when it can't be): the quench icon over a message. */
function Splash({ children }: { children: React.ReactNode }) {
	return (
		<div className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center text-muted-foreground">
			<QuenchIcon size={64} className="size-16" />
			<div className="flex items-center">{children}</div>
		</div>
	);
}

export function App() {
	const [session, setSession] = useState<Session>();
	const [fatal, setFatal] = useState<string>();
	const [contracts, setContracts] = useState<ContractInfo[]>([]);
	const [deployments, setDeployments] = useState<Deployment[]>([]);
	const [jobs, setJobs] = useState<VerifyJob[]>([]);
	const [pending, setPending] = useState<PendingDeploy[]>([]);
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	const [settings, setSettings] = useState<Settings>();
	const [price, setPrice] = useState<Price>();
	const [refreshKey, setRefreshKey] = useState(0);
	const sidebar = useSidebarWidth();
	const [tab, setTab] = useState<Tab>("deploy");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [selected, setSelected] = useState<string | undefined>(() => storage.get<string>("selected"));
	const select = useCallback((id: string) => {
		setSelected(id);
		storage.set("selected", id);
	}, []);
	const candidateCache = useRef(new Map<string, Promise<Candidates>>());

	// boot
	useEffect(() => {
		if (!hasToken()) return setFatal("Open quench with the full URL printed in your terminal (it includes an access token).");
		(async () => {
			try {
				const s = await api<Session>("/api/session");
				const [c, d, j, st, pe] = await Promise.all([
					api<ContractInfo[]>("/api/contracts"),
					api<Deployment[]>("/api/deployments"),
					api<VerifyJob[]>("/api/verify"),
					api<Settings>("/api/settings"),
					api<PendingDeploy[]>("/api/pending"),
				]);
				setPending(pe);
				setContracts(c);
				setDeployments(d);
				setJobs(j);
				setSettings(st);
				setSession(s);
				if (s.script) setTab("plan");
				// quench · <project folder> [· <plan>] · <network>
				document.title = ["quench", s.project.name, s.script?.path.split("/").at(-1), s.chain.name].filter(Boolean).join(" · ");
				setCodeCheck(async (a) => (await api<{ contract: boolean }>(`/api/code?address=${a}`)).contract);
				discover({ reconnect: !s.anvil });
				if (s.anvil) {
					await addDevWallet(s.anvil.accounts, async (method, params) => {
						const res = await api<{ result?: unknown; error?: { code: number; message: string } }>("/api/dev/rpc", { method, params });
						if (res.error) throw Object.assign(new Error(res.error.message), res.error);
						return res.result;
					}).catch((e) => console.error(e));
				}
			} catch (err) {
				setFatal(`Can't reach quench: ${(err as Error).message}. Is it still running?`);
			}
		})();
	}, []);

	// the gas token's USD price, refreshed every minute while enabled
	useEffect(() => {
		if (!session || !settings?.showPrices) {
			setPrice(undefined);
			return;
		}
		const load = () => api<Price>("/api/price").then(setPrice, () => {});
		void load();
		const t = setInterval(load, 60_000);
		return () => clearInterval(t);
	}, [session, settings?.showPrices]);

	const refreshDeployments = useCallback(async () => {
		const [d, c] = await Promise.all([api<Deployment[]>("/api/deployments"), api<ContractInfo[]>("/api/contracts")]);
		candidateCache.current.clear();
		setDeployments(d);
		setContracts(c);
		setRefreshKey((k) => k + 1);
	}, []);

	// is quench still there, and was out/ rebuilt behind its back?
	const { state: beat, out, setOut } = useHeartbeat();

	// after a rebuild (from this page or another): reload the contracts and what was prepared from them
	const outRev = useRef<number>(undefined);
	useEffect(() => {
		if (out === undefined) return;
		if (outRev.current !== undefined && outRev.current !== out.rev) {
			forgetDetails();
			void refreshDeployments();
		}
		outRev.current = out.rev;
	}, [out?.rev]);

	const rebuild = useCallback(async () => {
		setOut((o) => o && { ...o, rebuilding: true, error: null });
		try {
			setOut(await api<OutStatus>("/api/rebuild", {}));
		} catch (err) {
			setOut((o) => o && { ...o, rebuilding: false, error: (err as Error).message });
		}
	}, []);

	// poll pending deployments while any are waiting for confirmation
	const waiting = pending.some((p) => p.status === "pending");
	const every = session?.anvil ? 250 : 1500; // anvil mines at once
	useEffect(() => {
		if (!waiting) return;
		const t = setInterval(async () => {
			const next = await api<PendingDeploy[]>("/api/pending").catch(() => undefined);
			if (!next) return;
			setPending((prev) => {
				const finished = next.some((n) => n.status !== "pending" && prev.find((p) => p.id === n.id)?.status === "pending");
				if (finished) {
					void refreshDeployments();
					// verify-after-deploy jobs are started by the server: pick them up
					void api<VerifyJob[]>("/api/verify").then(setJobs, () => {});
				}
				return next;
			});
		}, every);
		return () => clearInterval(t);
	}, [waiting, every, refreshDeployments]);

	// poll verification jobs while any are running
	const running = jobs.some((j) => j.status === "running");
	useEffect(() => {
		if (!running) return;
		const t = setInterval(async () => {
			const next = await api<VerifyJob[]>("/api/verify").catch(() => undefined);
			if (!next) return;
			setJobs((prev) => {
				if (next.filter((j) => j.status === "verified").length !== prev.filter((j) => j.status === "verified").length) void refreshDeployments();
				return next;
			});
		}, 2000);
		return () => clearInterval(t);
	}, [running, refreshDeployments]);

	const ctx = useMemo<AppCtx | undefined>(() => {
		if (!session) return undefined;
		return {
			session,
			contracts,
			deployments,
			jobs,
			pending,
			trackPending(entry) {
				setPending((ps) => [...ps.filter((p) => p.id !== entry.id), entry]);
			},
			dismissed,
			dismiss(id) {
				setDismissed((d) => new Set([...d, id]));
			},
			price,
			settings,
			refreshKey,
			refreshDeployments,
			refreshJobs() {
				void api<VerifyJob[]>("/api/verify").then(setJobs, () => {});
			},
			verify(d, v: Verifier) {
				api<VerifyJob>("/api/verify", { label: d.label, version: d.version, verifier: v })
					.catch((err) => ({ label: d.label, version: d.version, verifier: v, status: "failed" as const, output: (err as Error).message, startedAt: Date.now() }))
					.then((job) => setJobs((js) => [...js.filter((j) => !(j.label === job.label && j.version === job.version && j.verifier === job.verifier)), job]));
			},
			candidates(t) {
				let p = candidateCache.current.get(t);
				if (!p) {
					p = api<Candidates>(`/api/candidates?type=${encodeURIComponent(t)}`);
					candidateCache.current.set(t, p);
				}
				return p;
			},
			async saveSettings(patch) {
				const { checks, ...next } = await api<Settings & { checks: Partial<Record<KeyKind, KeyCheck>> }>("/api/settings", patch);
				setSettings(next);
				setSession(await api<Session>("/api/session")); // verifier availability may have changed
				return checks;
			},
			openSettings: () => setSettingsOpen(true),
			fillForm(id, fill) {
				fillDraft(session.chain.id, id, fill);
				// a finished deployment of it would show in place of the form's preview
				const done = pending.filter((p) => p.contract === id && p.status !== "pending").map((p) => p.id);
				if (done.length) setDismissed((d) => new Set([...d, ...done]));
				select(id);
				setTab("deploy");
			},
			out,
			beat,
			rebuild,
			explorer(kind, v) {
				return session.chain.explorer ? `${session.chain.explorer}/${kind}/${v}` : undefined;
			},
		};
	}, [session, contracts, deployments, jobs, pending, dismissed, price, settings, refreshKey, refreshDeployments, out, beat, rebuild]);

	if (fatal) return <Splash>{fatal}</Splash>;
	if (!ctx) return <Splash><Loader2 className="mr-2 size-4 animate-spin" /> Loading…</Splash>;

	const contract = contracts.find((c) => c.id === selected && c.deployable);
	return (
		<AppContext.Provider value={ctx}>
			<Header tab={tab} onTab={setTab} />
			<OutBanner />
			{tab === "plan" ? (
				<main className="min-w-0 p-4 sm:p-6">
					<PlanView />
				</main>
			) : tab === "deploy" ? (
				<div className="relative grid md:grid-cols-[var(--sidebar)_1fr]" style={{ "--sidebar": `${sidebar.width}px` } as React.CSSProperties}>
					<SidebarHandle {...sidebar} />
					<ContractList
						selected={contract?.id}
						onSelect={select}
					/>
					<main className="min-w-0 p-4 sm:p-6">
						{contract ? (
							<DeployView key={contract.id} contract={contract} />
						) : (
							<div className="py-24 text-center text-muted-foreground">
								{contracts.some((c) => c.deployable) ? "Pick a contract to deploy" : "No deployable contracts in this project"}
							</div>
						)}
					</main>
				</div>
			) : tab === "selectors" ? (
				<Selectors />
			) : (
				<Deployments />
			)}
			<SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
		</AppContext.Provider>
	);
}

type ListView = "flat" | "tree";

/** A folder of the tree view: its subfolders and its files (each file's contracts), by name. */
type Folder = { path: string; folders: Map<string, Folder>; files: Map<string, ContractInfo[]>; categories: Set<Category> };

function folderTree(list: readonly ContractInfo[]): Folder {
	const root: Folder = { path: "", folders: new Map(), files: new Map(), categories: new Set() };
	for (const c of list) {
		const parts = c.path.split("/");
		const file = parts.pop()!;
		let dir = root;
		for (const p of parts) {
			let next = dir.folders.get(p);
			if (!next) dir.folders.set(p, (next = { path: dir.path ? `${dir.path}/${p}` : p, folders: new Map(), files: new Map(), categories: new Set() }));
			next.categories.add(c.category);
			dir = next;
		}
		dir.files.set(file, [...(dir.files.get(file) ?? []), c]);
	}
	return root;
}

const byName = <T,>(m: Map<string, T>) => [...m].sort(([a], [b]) => a.localeCompare(b));

/** Tree indent (rem): one step is a chevron (0.75rem) and its gap (0.125rem), so a row's icon sits under its folder's icon. */
const STEP = 0.875;
const folderIndent = (depth: number) => 0.5 + depth * STEP;
const itemIndent = (depth: number) => folderIndent(depth) + STEP;

const SIDEBAR = { initial: 300, min: 200, max: 560 };
const clampWidth = (w: number) => Math.round(Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, w)));

/** The contract list's width (px), remembered per browser. */
function useSidebarWidth() {
	const [width, setWidth] = useState(() => clampWidth(storage.get<number>("sidebarWidth") ?? SIDEBAR.initial));
	const set = (w: number) => {
		const next = clampWidth(w);
		setWidth(next);
		storage.set("sidebarWidth", next);
	};
	return { width, set };
}

/** The draggable line between the contract list and the page (desktop widths only). Double-click resets it. */
function SidebarHandle({ width, set }: ReturnType<typeof useSidebarWidth>) {
	const [dragging, setDragging] = useState(false);
	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label="Resize the contract list"
			aria-valuemin={SIDEBAR.min}
			aria-valuemax={SIDEBAR.max}
			aria-valuenow={width}
			tabIndex={0}
			title="Drag to resize; double-click to reset"
			className={cn(
				"absolute inset-y-0 z-20 hidden w-1.5 -translate-x-1/2 cursor-col-resize outline-none hover:bg-primary/40 focus-visible:bg-primary/40 md:block",
				dragging && "bg-primary/60",
			)}
			style={{ left: width }}
			onPointerDown={(e) => {
				e.preventDefault();
				e.currentTarget.setPointerCapture(e.pointerId);
				setDragging(true);
			}}
			onPointerMove={(e) => {
				if (!dragging) return;
				const left = e.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
				set(e.clientX - left);
			}}
			onPointerUp={() => setDragging(false)}
			onPointerCancel={() => setDragging(false)}
			onDoubleClick={() => set(SIDEBAR.initial)}
			onKeyDown={(e) => {
				if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
					e.preventDefault();
					set(width + (e.key === "ArrowLeft" ? -16 : 16));
				}
			}}
		/>
	);
}

function ContractList({ selected, onSelect }: { selected?: string; onSelect(id: string): void }) {
	const { contracts } = useApp();
	const [query, setQuery] = useState(() => storage.get<string>("query") ?? "");
	const [cats, setCats] = useState<Set<Category>>(() => new Set(storage.get<Category[]>("categories") ?? ["src"]));
	// "listView" held the choice while the flat list was the default; a new key starts everyone on folders
	const [view, setView] = useState<ListView>(() => storage.get<ListView>("contractView") ?? "tree");
	// folders opened or closed by hand; the rest follow the default (see `isOpen`)
	const [folders, setFolders] = useState<Record<string, boolean>>(() => storage.get<Record<string, boolean>>("folders") ?? {});
	const present = CATS.filter((c) => contracts.some((x) => x.deployable && x.category === c));
	// the folder view filters by folding instead; with one category there's nothing to filter
	// (and a saved filter that excludes it mustn't hide everything)
	const filtering = view === "flat" && present.length > 1;
	const q = query.toLowerCase();
	const list = contracts.filter((c) => c.deployable && (!filtering || cats.has(c.category)) && (!q || c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q)));
	const groups = new Map<string, ContractInfo[]>();
	for (const c of list) groups.set(c.path, [...(groups.get(c.path) ?? []), c]);

	const toggle = (c: Category) => {
		const next = new Set(cats);
		if (next.has(c)) next.delete(c);
		else next.add(c);
		setCats(next);
		storage.set("categories", [...next]);
	};
	const show = (v: ListView) => {
		setView(v);
		storage.set("contractView", v);
	};
	// a search shows every match; otherwise a top folder without src contracts (lib/, test/, script/) starts closed
	const isOpen = (f: Folder, depth: number) => !!q || (folders[f.path] ?? !(depth === 0 && !f.categories.has("src")));
	const fold = (f: Folder, depth: number) => {
		const next = { ...folders, [f.path]: !isOpen(f, depth) };
		setFolders(next);
		storage.set("folders", next);
	};

	const row = (c: ContractInfo, indent = 0.5) => <ContractRow key={c.id} c={c} indent={indent} selected={c.id === selected} onSelect={onSelect} />;

	const folder = (f: Folder, depth: number): React.ReactNode => (
		<>
			{byName(f.folders).map(([name, sub]) => {
				const open = isOpen(sub, depth);
				return (
					<div key={sub.path}>
						<button
							type="button"
							onClick={() => fold(sub, depth)}
							className="flex w-full min-w-0 items-center gap-0.5 rounded-md py-1 pr-2 text-left font-mono text-xs text-muted-foreground hover:bg-accent"
							style={{ paddingLeft: `${folderIndent(depth)}rem` }}
							title={sub.path}
							aria-expanded={open}
						>
							<ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
							{open ? <FolderOpen className="size-3.5 shrink-0" /> : <FolderClosed className="size-3.5 shrink-0" />}
							<span className="ml-1 min-w-0 truncate">{name}</span>
						</button>
						{open && folder(sub, depth + 1)}
					</div>
				);
			})}
			{byName(f.files).map(([file, cs]) =>
				// a file holding one contract of the same name is one row; otherwise the file, then its contracts
				cs.length === 1 && file === `${cs[0]!.name}.sol` ? (
					row(cs[0]!, itemIndent(depth))
				) : (
					<div key={`${f.path}/${file}`}>
						<div className="flex min-w-0 items-center gap-2 py-1 pr-2 font-mono text-xs text-muted-foreground" style={{ paddingLeft: `${itemIndent(depth)}rem` }} title={cs[0]!.path}>
							<File className="size-3.5 shrink-0" />
							<span className="min-w-0 truncate">{file}</span>
						</div>
						{cs.map((c) => row(c, itemIndent(depth + 1)))}
					</div>
				),
			)}
		</>
	);

	return (
		<aside className="border-b bg-card p-3 md:sticky md:top-[53px] md:h-[calc(100vh-53px)] md:overflow-auto md:border-r md:border-b-0">
			<div className="flex gap-2">
				<div className="relative min-w-0 flex-1">
					<Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
					<Input
						className="pl-8"
						placeholder="Search"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							storage.set("query", e.target.value);
						}}
					/>
				</div>
				<div className="flex shrink-0 rounded-md border p-0.5" role="group" aria-label="List view">
					<Button type="button" size="icon-sm" variant={view === "tree" ? "secondary" : "ghost"} className="size-7" title="By folder" aria-pressed={view === "tree"} onClick={() => show("tree")}>
						<FolderTree />
					</Button>
					<Button type="button" size="icon-sm" variant={view === "flat" ? "secondary" : "ghost"} className="size-7" title="By file" aria-pressed={view === "flat"} onClick={() => show("flat")}>
						<List />
					</Button>
				</div>
			</div>
			{filtering && (
				<div className="mt-3 flex flex-wrap gap-1.5">
					{present.map((c) => (
						<button key={c} type="button" onClick={() => toggle(c)}>
							<Badge variant={cats.has(c) ? "default" : "outline"} className={cn("cursor-pointer", !cats.has(c) && "text-muted-foreground")}>{c}</Badge>
						</button>
					))}
				</div>
			)}
			<div className={cn("mt-3 grid max-h-[40vh] grid-cols-[minmax(0,1fr)] overflow-auto md:max-h-none", view === "flat" && "gap-3")}>
				{list.length === 0 && <p className="px-2 py-4 text-sm text-muted-foreground">{contracts.length ? "No matching contracts" : "No contracts built"}</p>}
				{view === "tree"
					? folder(folderTree(list), 0)
					: [...groups].map(([path, cs]) => (
						<div key={path}>
							<div className="truncate px-2 py-1 font-mono text-[11px] text-muted-foreground" title={path}>{path}</div>
							{cs.map((c) => row(c))}
						</div>
					))}
			</div>
		</aside>
	);
}

function ContractRow({ c, indent, selected, onSelect }: { c: ContractInfo; indent: number; selected: boolean; onSelect(id: string): void }) {
	return (
		<button
			type="button"
			title={c.library ? `${c.id} (library)` : c.links?.length ? `${c.id}\nlinks ${c.links.map((l) => l.split(":").at(-1)).join(", ")}` : c.id}
			onClick={() => onSelect(c.id)}
			className={cn(
				"flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-2 text-left text-sm hover:bg-accent",
				selected && "bg-primary/10 font-medium text-foreground",
			)}
			style={{ paddingLeft: `${indent}rem` }}
		>
			<ContractIcon library={c.library} className="size-3.5" />
			<span className="min-w-0 truncate">{c.name}</span>
			{c.deployments > 0 && <Badge variant="secondary" className="ml-auto h-5 shrink-0 px-1.5 text-[11px]">{c.deployments}</Badge>}
		</button>
	);
}

