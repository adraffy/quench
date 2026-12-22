import { AlertTriangle, Braces, CheckCircle2, ChevronDown, Download, FileCode2, FileText, Import, Layers, Loader2, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type { CheckResult } from "../api.ts";
import { api, apiBlob } from "../api.ts";
import { saveFile } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { useApp } from "../context.ts";
import { ContractIcon, Hex, Ver } from "./common.tsx";
import { ImportDialog } from "./ImportDialog.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card } from "./ui/card.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { VerifyStatus } from "./Verify.tsx";

export function Deployments() {
	const { session, contracts, deployments, pending, refreshKey, out } = useApp();
	// a record's contract is a library if the build says so, or (no longer in the build) its code does
	const libraries = new Set(contracts.filter((c) => c.library).flatMap((c) => [c.id, c.fqn]));
	const checks = useChecks(refreshKey, out?.rev);
	const [importing, setImporting] = useState(false);
	const rows = [...deployments].sort((a, b) => b.block - a.block || a.label.localeCompare(b.label));
	// sent but not recorded yet (or failed): newest first, above the records
	const inflight = pending.filter((p) => p.status !== "confirmed").sort((a, b) => b.submittedAt - a.submittedAt);
	return (
		<div className="grid gap-4 p-4 sm:p-6">
			<div className="flex flex-wrap items-center gap-3">
				<h1 className="flex items-center gap-2 text-xl font-semibold"><Layers className="size-5" /> Deployments on {session.chain.name}</h1>
				<div className="ml-auto flex gap-2">
					<Button variant="outline" size="sm" onClick={() => setImporting(true)}><Import /> Import</Button>
					{rows.length > 0 && <ExportMenu />}
				</div>
				<ImportDialog open={importing} onOpenChange={setImporting} />
			</div>
			{rows.length === 0 && inflight.length === 0 ? (
				<p className="py-10 text-center text-muted-foreground">Nothing recorded on this chain yet. Deploy a contract, or import ones deployed some other way.</p>
			) : (
				<Card className="overflow-x-auto p-0">
					<table className="w-full text-sm">
						<thead className="bg-muted/50 text-left text-xs text-muted-foreground">
							<tr>{["Label", "Contract", "Address", "Deployed", "Method", "Status", ...(session.anvil ? [] : ["Verified"])].map((t) => <th key={t} className="px-4 py-2.5 font-medium">{t}</th>)}</tr>
						</thead>
						<tbody>
							{inflight.map((p) => (
								<tr key={p.id} className={cn("border-t", p.status === "failed" ? "bg-destructive/5" : "bg-primary/5")}>
									<td className="px-4 py-2.5 whitespace-nowrap">
										<span className="font-medium">{p.label}</span> <Ver n={p.version} />
									</td>
									<td className="px-4 py-2.5 font-mono text-xs">
										<span className="flex items-center gap-1.5"><ContractIcon library={libraries.has(p.contract)} className="size-3.5" />{p.contract.split(":").at(-1)?.split("@")[0]}</span>
									</td>
									<td className="px-4 py-2.5"><Hex value={p.address} nowrap /></td>
									<td className="px-4 py-2.5" colSpan={session.anvil ? 3 : 4}>
										{p.status === "pending" ? (
											<span className="inline-flex items-center gap-2 text-sm">
												<Loader2 className="size-3.5 animate-spin" /> confirming <Hex value={p.txHash} kind="tx" short />
											</span>
										) : (
											<span className="inline-flex items-center gap-2 text-sm text-destructive" title={p.error}>
												<AlertTriangle className="size-3.5" /> failed: {p.error}
											</span>
										)}
									</td>
								</tr>
							))}
							{rows.map((d) => (
								<tr key={`${d.label}@${d.version}`} className="border-t">
									<td className="px-4 py-2.5 whitespace-nowrap">
										<span className="font-medium">{d.label}</span> <Ver n={d.version} />
										{d.readonly && <Badge variant="outline" className="ml-2" title="from the real chain's records">real</Badge>}
										{d.adopted && <Badge variant="outline" className="ml-2" title="recorded from code already at its CREATE2 address, not deployed by quench">adopted</Badge>}
										{d.imported && <Badge variant="outline" className="ml-2" title={[d.imported.file ? `from ${d.imported.file} (${d.imported.from})` : "found by its address", ...(d.argsUnknown ? ["its constructor arguments aren't known"] : [])].join("\n")}>imported</Badge>}
									</td>
									<td className="px-4 py-2.5 font-mono text-xs" title={[d.artifact, ...Object.entries(d.libraries ?? {}).map(([l, a]) => `linked to ${l} at ${a}`)].join("\n")}>
										<span className="flex items-center gap-1.5">
											<ContractIcon library={libraries.has(d.artifact) || d.library} className="size-3.5" />
											<span>
												{d.artifact.split(":").at(-1)}
												{d.proxy && (
													<span
														className="text-muted-foreground"
														title={[`${d.proxy.kind === "ownable" ? "an ownable" : "an ERC-1967"} proxy, pointing at ${d.proxy.implementation}`, ...(d.upgrades ?? []).map((u) => `${u.timestamp.slice(0, 10)}: upgraded from ${u.from} to ${u.implementationLabel ? `${u.implementationLabel} v${u.implementationVersion}` : u.to}${u.call ? `, calling ${u.call}` : ""}`)].join("\n")}
													>
														{" → "}{d.proxy.implementationLabel ? `${d.proxy.implementationLabel} v${d.proxy.implementationVersion}` : d.proxy.implementation.slice(0, 10) + "…"}
														{d.upgrades?.length ? ` (upgraded${d.upgrades.length > 1 ? ` ${d.upgrades.length}×` : ""})` : ""}
													</span>
												)}
												{d.libraries && <span className="text-muted-foreground"> + {Object.keys(d.libraries).map((l) => l.split(":").at(-1)).join(", ")}</span>}
											</span>
										</span>
									</td>
									<td className="px-4 py-2.5"><Hex value={d.address} nowrap /></td>
									<td className="px-4 py-2.5 whitespace-nowrap" title={d.block ? `block ${d.block}` : undefined}>{d.timestamp ? new Date(d.timestamp).toLocaleString() : <span className="text-muted-foreground">unknown</span>}</td>
									<td className="px-4 py-2.5 text-xs">{d.method?.toUpperCase() ?? <span className="text-muted-foreground" title="a contract created it, or its transaction wasn't found">unknown</span>}</td>
									<td className="px-4 py-2.5"><CheckStatus r={checks?.get(`${d.label}@${d.version}`)} loading={!checks} /></td>
									{!session.anvil && <td className="px-4 py-2.5"><VerifyStatus d={d} /></td>}
								</tr>
							))}
						</tbody>
					</table>
				</Card>
			)}
		</div>
	);
}

/** Each record against the chain (and each label's latest against the build), by "label@version". */
function useChecks(...deps: unknown[]) {
	const [checks, setChecks] = useState<Map<string, CheckResult>>();
	useEffect(() => {
		let live = true;
		api<CheckResult[]>("/api/check")
			.then((rs) => live && setChecks(new Map(rs.map((r) => [`${r.label}@${r.version}`, r]))))
			.catch(() => live && setChecks(new Map()));
		return () => {
			live = false;
		};
	}, deps);
	return checks;
}

function CheckStatus({ r, loading }: { r?: CheckResult; loading: boolean }) {
	if (!r) return loading ? <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> checking</span> : null;
	const contract = r.artifact.split(":").at(-1);
	const line = (() => {
		switch (r.code) {
			case "ok": return <span className="inline-flex items-center gap-1.5 text-success" title="the recorded code is at this address"><CheckCircle2 className="size-3.5" /> on chain</span>;
			case "missing": return <span className="inline-flex items-center gap-1.5 text-destructive" title="the chain has no code at this address"><XCircle className="size-3.5" /> no code</span>;
			case "different": return <span className="inline-flex items-center gap-1.5 text-destructive" title="the code at this address isn't the recorded code"><XCircle className="size-3.5" /> different code</span>;
			case "error": return <span className="inline-flex items-center gap-1.5 text-muted-foreground" title={r.error}><AlertTriangle className="size-3.5" /> couldn't check</span>;
		}
	})();
	return (
		<span className="grid gap-0.5 text-xs whitespace-nowrap">
			{line}
			{r.implementation && <span className="text-destructive" title={`its ERC-1967 slot points at ${r.implementation}, not the implementation its record names: it was upgraded some other way`}>other implementation</span>}
			{r.build === "changed" && <span className="text-warning" title={`the build has different code for ${contract}; deploying it would make v${r.version + 1}`}>build differs</span>}
			{r.build === "gone" && <span className="text-muted-foreground" title={`${contract} isn't in the build anymore`}>not in the build</span>}
		</span>
	);
}

const EXPORTS = [
	{ format: "json", query: "", ext: "json", label: "JSON", note: "address, version, contract, block, tx", icon: <Braces /> },
	{ format: "json", query: "&abi", ext: "json", label: "JSON with ABIs", note: "for frontends that need the ABI too", icon: <Braces /> },
	{ format: "ts", query: "", ext: "ts", label: "TypeScript constants", note: "deployments[chainId].Label, as const", icon: <FileCode2 /> },
	{ format: "md", query: "", ext: "md", label: "Markdown table", note: "for a README, with explorer links", icon: <FileText /> },
] as const;

/** This chain's addresses (each label's latest version) as a file; `quench export` does every chain. */
function ExportMenu() {
	const { session } = useApp();
	const save = async (e: (typeof EXPORTS)[number]) => {
		try {
			saveFile(await apiBlob(`/api/export?format=${e.format}${e.query}`), `deployments.${session.chain.id}.${e.ext}`);
		} catch (err) {
			alert((err as Error).message);
		}
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="outline" size="sm"><Download /> Export <ChevronDown className="opacity-60" /></Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Latest version of each label on {session.chain.name}</DropdownMenuLabel>
				<DropdownMenuSeparator />
				{EXPORTS.map((e) => (
					<DropdownMenuItem key={e.label} onClick={() => void save(e)} className="items-start">
						<span className="mt-0.5 text-muted-foreground [&_svg]:size-4">{e.icon}</span>
						<span className="grid">
							<span>{e.label}</span>
							<span className="text-xs text-muted-foreground">{e.note}</span>
						</span>
					</DropdownMenuItem>
				))}
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
					Every chain: <code className="font-mono">quench export json|md|ts</code>
				</DropdownMenuLabel>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
