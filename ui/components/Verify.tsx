import { Loader2, RotateCcw, ShieldCheck, ShieldX } from "lucide-react";
import type { Deployment, Verifier } from "../api.ts";
import { useApp } from "../context.ts";
import { isSolarVersion, SOLAR_VERIFY_HINT } from "../lib/format.ts";
import { storage } from "../lib/storage.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SectionDivider } from "./Section.tsx";
import { Checkbox } from "./ui/checkbox.tsx";

export const VERIFIER_NAMES: Record<Verifier, string> = { etherscan: "Etherscan", sourcify: "Sourcify", blockscout: "Blockscout" };

/** "Verify after deploy" / "Verify deployments": one checkbox per verifier, stacked; unavailable ones say why on hover. */
export function VerifyChoices({ title, value, onChange }: { title: string; value: Verifier[]; onChange(v: Verifier[]): void }) {
	const { session, openSettings } = useApp();
	return (
		<div className="grid gap-3 text-sm">
			<SectionDivider title={title} />
			<div className="grid gap-1.5">
				{(Object.keys(session.verifiers) as Verifier[]).map((v) => {
					const why = session.verifiers[v];
					return (
						<div key={v} className="flex items-center gap-2">
							<label className={cn("flex items-center gap-2", why && "opacity-50")} title={why ?? ""}>
								<Checkbox
									disabled={!!why}
									checked={value.includes(v) && !why}
									onCheckedChange={(c) => {
										const next = c ? [...new Set([...value, v])] : value.filter((x) => x !== v);
										onChange(next);
										storage.set("verifyAfter", next);
									}}
								/>
								{VERIFIER_NAMES[v]}
							</label>
							{v === "etherscan" && why && (
								<Button variant="link" size="xs" className="h-auto p-0" onClick={openSettings}>add an API key</Button>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}

/** Verification status per verifier, with buttons to start or retry. */
export function VerifyStatus({ d }: { d: Deployment }) {
	const { session, deployments, jobs, verify } = useApp();
	const cur = deployments.find((x) => x.label === d.label && x.version === d.version) ?? d;
	if (isSolarVersion(cur.compiler) && !Object.values(cur.verified).some(Boolean)) {
		return <span className="cursor-help text-xs text-muted-foreground underline decoration-dotted" title={SOLAR_VERIFY_HINT}>Solar build · can't verify</span>;
	}
	const items = (Object.keys(session.verifiers) as Verifier[]).flatMap((v) => {
		const job = jobs.find((j) => j.label === d.label && j.version === d.version && j.verifier === v);
		const why = session.verifiers[v];
		if (cur.verified[v]) {
			return [<Badge key={v} variant="secondary" className="text-success" title={job?.output}><ShieldCheck /> {VERIFIER_NAMES[v]}</Badge>];
		}
		if (job?.status === "running") {
			return [<Badge key={v} variant="outline"><Loader2 className="animate-spin" /> {VERIFIER_NAMES[v]}</Badge>];
		}
		const failed = job?.status === "failed";
		if (why || cur.readonly || cur.ephemeral) {
			return failed ? [<Badge key={v} variant="outline" className="text-destructive" title={job!.output}><ShieldX /> {VERIFIER_NAMES[v]}</Badge>] : [];
		}
		return [
			<Button key={v} type="button" size="xs" variant={failed ? "outline" : "secondary"} className={failed ? "text-destructive" : ""} title={failed ? job!.output : `forge verify-contract --verifier ${v}`} onClick={() => verify(d, v)}>
				{failed ? <RotateCcw /> : <ShieldCheck />} {failed ? `Retry ${VERIFIER_NAMES[v]}` : `Verify on ${VERIFIER_NAMES[v]}`}
			</Button>,
		];
	});
	return items.length ? <span className="inline-flex flex-wrap items-center gap-1.5">{items}</span> : <span className="text-muted-foreground">—</span>;
}
