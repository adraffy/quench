import { FileCode2, Loader2, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Candidates, ContractInfo, Deployment, OutStatus, PendingDeploy, Ping, Price, Session, Settings, Verifier, VerifyJob } from "./api.ts";
import { api, ApiError, hasToken } from "./api.ts";
import { DeployView } from "./components/DeployView.tsx";
import { Deployments } from "./components/Deployments.tsx";
import { PlanView } from "./components/PlanView.tsx";
import type { Tab } from "./components/Header.tsx";
import { Header } from "./components/Header.tsx";
import { OutBanner } from "./components/OutBanner.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { Badge } from "./components/ui/badge.tsx";
import { Input } from "./components/ui/input.tsx";
import type { AppCtx } from "./context.ts";
import { AppContext, useApp } from "./context.ts";
import { storage } from "./lib/storage.ts";
import { cn } from "./lib/utils.ts";
import { addDevWallet, discover, setCodeCheck } from "./wallet.ts";

type Category = ContractInfo["category"];
const CATS: Category[] = ["src", "lib", "test", "script", "other"];

function Splash({ children }: { children: React.ReactNode }) {
	return <div className="flex min-h-screen items-center justify-center p-6 text-center text-muted-foreground">{children}</div>;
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
	const [tab, setTab] = useState<Tab>("deploy");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [selected, setSelected] = useState<string | undefined>(() => storage.get<string>("selected"));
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

	// ETH/USD price, refreshed every minute while enabled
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

	// heartbeat: is quench still there, and was out/ rebuilt behind its back?
	const [out, setOut] = useState<OutStatus>();
	const [offline, setOffline] = useState(false);
	useEffect(() => {
		if (!session) return;
		const beat = async () => {
			try {
				const p = await api<Ping>("/api/ping");
				setOffline(false);
				setOut((prev) => (JSON.stringify(prev) === JSON.stringify(p.out) ? prev : p.out));
			} catch (err) {
				if (!(err instanceof ApiError)) setOffline(true);
			}
		};
		void beat();
		const t = setInterval(beat, 3000);
		return () => clearInterval(t);
	}, [session]);

	// after a rebuild (from this page or another): reload the contracts and what was prepared from them
	const outRev = useRef<number>(undefined);
	useEffect(() => {
		if (out === undefined) return;
		if (outRev.current !== undefined && outRev.current !== out.rev) void refreshDeployments();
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
		}, 1500);
		return () => clearInterval(t);
	}, [waiting, refreshDeployments]);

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
				const next = await api<Settings>("/api/settings", patch);
				setSettings(next);
				setSession(await api<Session>("/api/session")); // verifier availability may have changed
			},
			openSettings: () => setSettingsOpen(true),
			out,
			rebuild,
			explorer(kind, v) {
				return session.chain.explorer ? `${session.chain.explorer}/${kind}/${v}` : undefined;
			},
		};
	}, [session, contracts, deployments, jobs, pending, dismissed, price, settings, refreshKey, refreshDeployments, out, rebuild]);

	if (fatal) return <Splash>{fatal}</Splash>;
	if (!ctx) return <Splash><Loader2 className="mr-2 size-4 animate-spin" /> Loading…</Splash>;

	const contract = contracts.find((c) => c.id === selected && c.deployable);
	return (
		<AppContext.Provider value={ctx}>
			<Header tab={tab} onTab={setTab} />
			<OutBanner offline={offline} />
			{tab === "plan" ? (
				<main className="min-w-0 p-4 sm:p-6">
					<PlanView />
				</main>
			) : tab === "deploy" ? (
				<div className="grid md:grid-cols-[17rem_1fr]">
					<ContractList
						selected={contract?.id}
						onSelect={(id) => {
							setSelected(id);
							storage.set("selected", id);
						}}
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
			) : (
				<Deployments />
			)}
			<SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
		</AppContext.Provider>
	);
}

function ContractList({ selected, onSelect }: { selected?: string; onSelect(id: string): void }) {
	const { contracts } = useApp();
	const [query, setQuery] = useState(() => storage.get<string>("query") ?? "");
	const [cats, setCats] = useState<Set<Category>>(() => new Set(storage.get<Category[]>("categories") ?? ["src"]));
	const present = new Set(contracts.filter((c) => c.deployable).map((c) => c.category));
	const q = query.toLowerCase();
	const list = contracts.filter((c) => c.deployable && cats.has(c.category) && (!q || c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q)));
	const groups = new Map<string, ContractInfo[]>();
	for (const c of list) groups.set(c.path, [...(groups.get(c.path) ?? []), c]);

	const toggle = (c: Category) => {
		const next = new Set(cats);
		if (next.has(c)) next.delete(c);
		else next.add(c);
		setCats(next);
		storage.set("categories", [...next]);
	};

	return (
		<aside className="border-b bg-card p-3 md:sticky md:top-[53px] md:h-[calc(100vh-53px)] md:overflow-auto md:border-r md:border-b-0">
			<div className="relative">
				<Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
				<Input
					className="pl-8"
					placeholder="Search contracts"
					value={query}
					onChange={(e) => {
						setQuery(e.target.value);
						storage.set("query", e.target.value);
					}}
				/>
			</div>
			<div className="my-3 flex flex-wrap gap-1.5">
				{CATS.filter((c) => present.has(c)).map((c) => (
					<button key={c} type="button" onClick={() => toggle(c)}>
						<Badge variant={cats.has(c) ? "default" : "outline"} className={cn("cursor-pointer", !cats.has(c) && "text-muted-foreground")}>{c}</Badge>
					</button>
				))}
			</div>
			<div className="grid max-h-[40vh] gap-3 overflow-auto md:max-h-none">
				{list.length === 0 && <p className="px-2 py-4 text-sm text-muted-foreground">{contracts.length ? "No matching contracts" : "No contracts built"}</p>}
				{[...groups].map(([path, cs]) => (
					<div key={path}>
						<div className="truncate px-2 py-1 font-mono text-[11px] text-muted-foreground" title={path}>{path}</div>
						{cs.map((c) => (
							<button
								key={c.id}
								type="button"
								title={c.blocked ?? c.id}
								onClick={() => onSelect(c.id)}
								className={cn(
									"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
									c.id === selected && "bg-primary/10 font-medium text-foreground",
									c.blocked && "text-muted-foreground",
								)}
							>
								<FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="truncate">{c.name}</span>
								{c.deployments > 0 && <Badge variant="secondary" className="ml-auto h-5 px-1.5 text-[11px]">{c.deployments}</Badge>}
							</button>
						))}
					</div>
				))}
			</div>
		</aside>
	);
}

