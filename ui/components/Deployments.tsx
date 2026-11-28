import { Layers } from "lucide-react";
import { useApp } from "../context.ts";
import { Hex } from "./common.tsx";
import { Badge } from "./ui/badge.tsx";
import { Card } from "./ui/card.tsx";
import { VerifyStatus } from "./Verify.tsx";

export function Deployments() {
	const { session, deployments } = useApp();
	const rows = [...deployments].sort((a, b) => b.block - a.block || a.label.localeCompare(b.label));
	return (
		<div className="mx-auto grid max-w-6xl gap-4 p-4 sm:p-6">
			<h1 className="flex items-center gap-2 text-xl font-semibold"><Layers className="size-5" /> Deployments on {session.chain.name}</h1>
			{rows.length === 0 ? (
				<p className="py-10 text-center text-muted-foreground">Nothing deployed on this chain yet.</p>
			) : (
				<Card className="overflow-x-auto p-0">
					<table className="w-full text-sm">
						<thead className="bg-muted/50 text-left text-xs text-muted-foreground">
							<tr>{["Label", "Address", "Contract", "Deployed", "Method", "Verified"].map((t) => <th key={t} className="px-4 py-2.5 font-medium">{t}</th>)}</tr>
						</thead>
						<tbody>
							{rows.map((d) => (
								<tr key={`${d.label}@${d.version}`} className="border-t">
									<td className="px-4 py-2.5 whitespace-nowrap">
										<span className="font-medium">{d.label}</span> <span className="text-muted-foreground">v{d.version}</span>
										{d.readonly && <Badge variant="outline" className="ml-2" title="from the real chain's records">real</Badge>}
										{d.ephemeral && <Badge variant="outline" className="ml-2">anvil</Badge>}
									</td>
									<td className="px-4 py-2.5"><Hex value={d.address} short /></td>
									<td className="px-4 py-2.5 font-mono text-xs" title={d.artifact}>{d.artifact.split(":").at(-1)}</td>
									<td className="px-4 py-2.5 whitespace-nowrap" title={`block ${d.block}`}>{new Date(d.timestamp).toLocaleString()}</td>
									<td className="px-4 py-2.5 text-xs">{d.method.toUpperCase()}</td>
									<td className="px-4 py-2.5"><VerifyStatus d={d} /></td>
								</tr>
							))}
						</tbody>
					</table>
				</Card>
			)}
		</div>
	);
}
