import { FolderOpen, FolderSearch, Import, Loader2, MapPin, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { planVersions } from "../../src/importplan.ts";
import type { ImportCandidate, ImportProgress, ImportResult, ImportSource } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import { cn } from "../lib/utils.ts";
import { ContractIcon, HelpLink, Hex, Ver } from "./common.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** Not folder paths: the select's other choices. */
const ADDRESS = "\0address";
const FOLDER = "\0folder";

type Row = ImportCandidate & { chosen: boolean };

/** Record contracts deployed some other way: from a hardhat-deploy or forge folder, or one by its address. */
export function ImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
	const { session, deployments, refreshDeployments } = useApp();
	const [sources, setSources] = useState<ImportSource[]>();
	const [from, setFrom] = useState(ADDRESS);
	const [folder, setFolder] = useState("");
	const [address, setAddress] = useState("");
	const [tx, setTx] = useState("");
	const [rows, setRows] = useState<Row[]>();
	const [busy, setBusy] = useState<"looking" | "importing">();
	const [error, setError] = useState<string>();
	const [failed, setFailed] = useState<ImportResult[]>([]);

	const look = async (what: { folder: string } | { address: string; tx?: string }) => {
		setBusy("looking");
		setError(undefined);
		setFailed([]);
		setRows(undefined);
		try {
			const found = await api<ImportCandidate[]>("/api/import/find", what);
			setRows(found.map((c) => ({ ...c, chosen: !c.blocked })));
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(undefined);
		}
	};

	/** the system's folder dialog, while it's open */
	const [choosing, setChoosing] = useState(false);
	const chooser = useRef<AbortController>(null);
	const choose = async () => {
		const mine = (chooser.current = new AbortController());
		setChoosing(true);
		setError(undefined);
		try {
			const { folder } = await api<{ folder: string | null }>("/api/import/choose", {}, mine.signal);
			if (mine.signal.aborted || !folder) return;
			setFolder(folder);
			void look({ folder });
		} catch (err) {
			if (!mine.signal.aborted) setError((err as Error).message);
		} finally {
			if (chooser.current === mine) setChoosing(false);
		}
	};

	const pick = (value: string) => {
		chooser.current?.abort();
		setFrom(value);
		setRows(undefined);
		setError(undefined);
		setFailed([]);
		if (value !== ADDRESS && value !== FOLDER) void look({ folder: value });
	};

	useEffect(() => {
		if (!open) return;
		setSources(undefined);
		setFolder("");
		setAddress("");
		setTx("");
		void api<ImportSource[]>("/api/import")
			.catch(() => [])
			.then((found) => {
				setSources(found);
				pick(found[0]?.path ?? ADDRESS);
			});
		return () => chooser.current?.abort();
	}, [open]);

	const progress = useProgress(!!busy);
	const chosen = (rows ?? []).filter((r) => r.chosen && !r.blocked);
	const plans = new Map(planVersions(chosen, deployments).map((p, i) => [chosen[i]!.id, p]));
	const ready = chosen.filter((r) => "version" in plans.get(r.id)!);
	const change = (id: string, patch: Partial<Row>) => setRows((was) => was?.map((r) => (r.id === id ? { ...r, ...patch } : r)));

	const run = async () => {
		setBusy("importing");
		setError(undefined);
		try {
			const results = await api<ImportResult[]>("/api/import", { rows: ready.map(({ id, label }) => ({ id, label })) });
			await refreshDeployments();
			const bad = results.filter((r) => r.error);
			setFailed(bad);
			if (!bad.length) onOpenChange(false);
			else setRows((was) => was?.filter((r) => !results.some((x) => x.record && x.address === r.address)));
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(undefined);
		}
	};

	return (
		<Dialog open={open} onOpenChange={(o) => busy !== "importing" && onOpenChange(o)}>
			<DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_auto_minmax(0,1fr)_auto] sm:max-w-4xl">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2"><Import className="size-4" /> Import deployments on {session.chain.name}</DialogTitle>
					<DialogDescription>Record contracts that were deployed some other way. Their files aren't changed. <HelpLink topic="import">How it works</HelpLink></DialogDescription>
				</DialogHeader>

				<div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
					<Select value={from} onValueChange={pick} disabled={!sources || !!busy}>
						<SelectTrigger size="sm" className="w-full min-w-0 *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:overflow-hidden" aria-label="Import from"><SelectValue /></SelectTrigger>
						<SelectContent position="popper">
							{sources?.map((s) => (
								<SelectItem key={s.path} value={s.path}>
									<FolderOpen /> <span className="truncate font-mono text-xs">{s.path}</span>
									<span className="hidden text-xs text-muted-foreground sm:inline">{s.kind} · {s.files} file{s.files === 1 ? "" : "s"}</span>
								</SelectItem>
							))}
							<SelectItem value={ADDRESS}><MapPin /> A contract's address</SelectItem>
							<SelectItem value={FOLDER}><FolderOpen /> Another folder</SelectItem>
						</SelectContent>
					</Select>
					{from === ADDRESS && (
						<form
							className="grid gap-3"
							onSubmit={(e) => {
								e.preventDefault();
								void look({ address, tx: tx || undefined });
							}}
						>
							<div className="grid gap-1.5">
								<Label htmlFor="import-address">Address</Label>
								<Input id="import-address" className="font-mono text-xs" placeholder="0x…" value={address} onChange={(e) => setAddress(e.target.value)} />
							</div>
							<div className="grid gap-1.5">
								<Label htmlFor="import-tx">Deployment transaction</Label>
								<Input id="import-tx" className="font-mono text-xs" placeholder="optional: quench looks for it" value={tx} onChange={(e) => setTx(e.target.value)} />
								<p className="text-xs text-muted-foreground">The constructor arguments are read from it. Finding it needs an RPC with old state; if yours has none, paste its hash.</p>
							</div>
							<Button type="submit" size="sm" variant="outline" className="justify-self-start" disabled={!address.trim() || !!busy}><Search /> Find</Button>
						</form>
					)}
					{from === FOLDER && (
						<form
							className="grid gap-1.5"
							onSubmit={(e) => {
								e.preventDefault();
								void look({ folder });
							}}
						>
							<Label htmlFor="import-folder">Folder</Label>
							<div className="flex flex-wrap gap-2">
								<Input id="import-folder" className="min-w-52 flex-1 font-mono text-xs" placeholder="lib/ens-contracts/deployments/mainnet" value={folder} disabled={choosing} onChange={(e) => setFolder(e.target.value)} />
								{session.chooseFolder && (
									<Button type="button" size="sm" variant="outline" className="h-9" disabled={choosing || !!busy} onClick={() => void choose()}>
										{choosing ? <Loader2 className="animate-spin" /> : <FolderSearch />} Choose…
									</Button>
								)}
								<Button type="submit" size="sm" variant="outline" className="h-9" disabled={!folder.trim() || choosing || !!busy}><Search /> Find</Button>
							</div>
							<p className="text-xs text-muted-foreground">{choosing ? "Choose it in the dialog your system opened (it may be behind this window)." : session.chooseFolder ? "Relative to the project, or a full path." : "On quench's machine: relative to the project, or a full path."}</p>
						</form>
					)}
				</div>

				<div className="min-h-0 min-w-0 overflow-auto">
					{(busy === "looking" || !sources) && <div className="py-6"><Progress what="Comparing with the chain" progress={progress} /></div>}
					{rows && <Rows rows={rows} plans={plans} change={change} setAll={(on) => setRows(rows.map((r) => ({ ...r, chosen: on && !r.blocked })))} />}
				</div>

				<div className="grid gap-3">
					{error && <p className="text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>}
					{failed.map((f) => <p key={f.address} className="text-sm text-destructive [overflow-wrap:anywhere]"><b>{f.label}</b>: {f.error}</p>)}
					{busy === "importing" && <Progress what="Reading deployment transactions" progress={progress} />}
					<DialogFooter>
						<Button type="button" variant="outline" disabled={busy === "importing"} onClick={() => onOpenChange(false)}>Cancel</Button>
						<Button type="button" disabled={!ready.length || !!busy} onClick={() => void run()}>
							{busy === "importing" ? <Loader2 className="animate-spin" /> : <Import />} {busy === "importing" ? "Importing" : "Import"} {ready.length > 0 && ready.length}
						</Button>
					</DialogFooter>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** Asks how far quench is while it's `busy`. */
function useProgress(busy: boolean) {
	const [progress, setProgress] = useState<ImportProgress | null>(null);
	useEffect(() => {
		setProgress(null);
		if (!busy) return;
		let live = true;
		const timer = setInterval(() => {
			api<ImportProgress | null>("/api/import/progress").then((p) => live && setProgress(p)).catch(() => {});
		}, 300);
		return () => {
			live = false;
			clearInterval(timer);
		};
	}, [busy]);
	return progress;
}

function Progress({ what, progress }: { what: string; progress: ImportProgress | null }) {
	const { done, total, waiting } = progress ?? { done: 0, total: 0, waiting: false };
	return (
		<div className="grid gap-2 text-sm text-muted-foreground">
			<p className="flex items-center gap-2">
				<Loader2 className="size-4 shrink-0 animate-spin" /> {what}
				{total > 0 && <span className="ml-auto whitespace-nowrap tabular-nums">{done} of {total}</span>}
			</p>
			<div role="progressbar" aria-label={what} aria-valuemin={0} aria-valuemax={total || undefined} aria-valuenow={total ? done : undefined} className="h-1.5 overflow-hidden rounded-full bg-muted">
				<div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${total ? (100 * done) / total : 0}%` }} />
			</div>
			{waiting && <p className="text-xs text-warning">Waiting: this RPC limits how often it can be asked. One of your own (quench rpc) is faster.</p>}
		</div>
	);
}

function Rows({ rows, plans, change, setAll }: { rows: Row[]; plans: Map<string, ReturnType<typeof planVersions>[number]>; change(id: string, patch: Partial<Row>): void; setAll(on: boolean): void }) {
	const open = rows.filter((r) => !r.blocked);
	const on = open.filter((r) => r.chosen).length;
	// what can be imported first; the rest is there to say why not
	const sorted = [...rows].sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
	return (
		<table className="w-full text-sm">
			<thead className="sticky top-0 z-10 bg-popover text-left text-xs text-muted-foreground">
				<tr>
					<th className="px-2 py-2"><Checkbox aria-label="Import all" disabled={!open.length} checked={on === 0 ? false : on === open.length ? true : "indeterminate"} onCheckedChange={(v) => setAll(v === true)} /></th>
					{["Label", "Version", "Contract", "Address", "Code"].map((t) => <th key={t} className="px-2 py-2 font-medium">{t}</th>)}
				</tr>
			</thead>
			<tbody>
				{sorted.map((r) => {
					const plan = plans.get(r.id);
					return (
						<tr key={r.id} className={cn("border-t", r.blocked && "text-muted-foreground")}>
							<td className="px-2 py-1.5"><Checkbox aria-label={`Import ${r.label}`} disabled={!!r.blocked} checked={r.chosen && !r.blocked} onCheckedChange={(v) => change(r.id, { chosen: v === true })} /></td>
							<td className="px-2 py-1.5">
								{r.blocked ? <span className="px-2">{r.label}</span> : <Input aria-label={`Label for ${r.address}`} className="h-7 w-56 px-2 text-sm" value={r.label} onChange={(e) => change(r.id, { label: e.target.value })} />}
							</td>
							<td className="px-2 py-1.5">{plan && "version" in plan && <Ver n={plan.version} />}</td>
							<td className="px-2 py-1.5 font-mono text-xs" title={r.artifact}>
								<span className="flex items-center gap-1.5"><ContractIcon library={r.library} className="size-3.5" />{r.artifact.split(":").at(-1)}{r.implementation && <span className="text-muted-foreground" title={`points at ${r.implementation}`}>proxy</span>}</span>
							</td>
							<td className="px-2 py-1.5"><Hex value={r.address} short /></td>
							<td className="px-2 py-1.5 text-xs">
								{r.blocked ? r.blocked
									: plan && "blocked" in plan ? <span className="text-warning">{plan.blocked}</span>
									: r.build === "same" ? <span className="text-success">same as the build</span>
									: <span className="text-muted-foreground" title={r.code === "unknown" ? "its file has only an address and an ABI, so the code on chain is recorded as it is" : undefined}>{r.build === "changed" ? "build differs" : "not in the build"}{r.code === "unknown" && ", ABI only"}</span>}
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}
