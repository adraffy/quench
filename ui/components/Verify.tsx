import { ExternalLink, KeyRound, Loader2, RotateCcw, ShieldCheck, ShieldX } from "lucide-react";
import { useState } from "react";
import type { Deployment, Verifier, VerifyJob } from "../api.ts";
import { solarProblem, solarVersion } from "../../src/solar.ts";
import { useApp } from "../context.ts";
import { storage } from "../lib/storage.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { CopyButton, Ver } from "./common.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { SectionDivider } from "./Section.tsx";
import { Checkbox } from "./ui/checkbox.tsx";

export const VERIFIER_NAMES: Record<Verifier, string> = { etherscan: "Etherscan", sourcify: "Sourcify", blockscout: "Blockscout" };

/** "Verify after Deploy" / "Verification": one checkbox per verifier, stacked; unavailable ones say why on hover. */
export function VerifyChoices({ title, compiler, value, onChange }: { title: string; /** what the code was built with: not every verifier takes Solar */ compiler?: string; value: Verifier[]; onChange(v: Verifier[]): void }) {
	const { session, openSettings } = useApp();
	return (
		<div className="grid gap-2 text-sm">
			<SectionDivider title={title} help="verification" />
			<div className="grid gap-1.5">
				{(Object.keys(session.verifiers) as Verifier[]).map((v) => {
					const solar = solarProblem(v, compiler);
					const why = solar ?? session.verifiers[v];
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
							{v === "etherscan" && why && !solar && (
								<Button variant="link" size="xs" className="h-auto p-0" onClick={openSettings}>add an API key</Button>
							)}
						</div>
					);
				})}
			</div>
			{solarVersion(compiler) && <p className="text-xs text-muted-foreground">{upperFirst(solarProblem("sourcify", compiler) ?? solarProblem("etherscan", compiler)!)}.</p>}
		</div>
	);
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Verification status per verifier, with buttons to start or retry. */
export function VerifyStatus({ d }: { d: Deployment }) {
	const { session, deployments, jobs, verify } = useApp();
	const [shown, setShown] = useState<Verifier>();
	const cur = deployments.find((x) => x.label === d.label && x.version === d.version) ?? d;
	const tooOld = solarProblem("sourcify", cur.compiler);
	if (tooOld && !Object.values(cur.verified).some(Boolean)) {
		return <span className="cursor-help text-xs text-muted-foreground underline decoration-dotted" title={upperFirst(tooOld)}>Solar build · can't verify</span>;
	}
	const items = (Object.keys(session.verifiers) as Verifier[]).flatMap((v) => {
		const job = jobs.find((j) => j.label === d.label && j.version === d.version && j.verifier === v);
		const why = session.verifiers[v] ?? solarProblem(v, cur.compiler);
		if (cur.verified[v]) {
			return [<Badge key={v} variant="secondary" className="text-success" title={job?.output}><ShieldCheck /> {VERIFIER_NAMES[v]}</Badge>];
		}
		if (job?.status === "running") {
			return [<Badge key={v} variant="outline"><Loader2 className="animate-spin" /> {VERIFIER_NAMES[v]}</Badge>];
		}
		const failed = job?.status === "failed";
		if (why || cur.readonly || cur.ephemeral) {
			return failed ? [<Badge key={v} variant="outline" className="text-destructive"><ShieldX /> {VERIFIER_NAMES[v]}</Badge>, <WhyButton key={`${v}-why`} v={v} onClick={() => setShown(v)} />] : [];
		}
		return [
			<Button key={v} type="button" size="xs" variant={failed ? "outline" : "secondary"} className={failed ? "text-destructive" : ""} title={`forge verify-contract --verifier ${v}`} onClick={() => verify(d, v)}>
				{failed ? <RotateCcw /> : <ShieldCheck />} {failed ? `Retry ${VERIFIER_NAMES[v]}` : `Verify on ${VERIFIER_NAMES[v]}`}
			</Button>,
			...(failed ? [<WhyButton key={`${v}-why`} v={v} onClick={() => setShown(v)} />] : []),
		];
	});
	const failure = shown && jobs.find((j) => j.label === d.label && j.version === d.version && j.verifier === shown && j.status === "failed");
	return (
		<>
			{items.length ? <span className="inline-flex flex-wrap items-center gap-1.5">{items}</span> : <span className="text-muted-foreground">—</span>}
			{failure && <FailureDialog job={failure} onClose={() => setShown(undefined)} />}
		</>
	);
}

const WhyButton = ({ v, onClick }: { v: Verifier; onClick(): void }) => (
	<Button type="button" size="xs" variant="link" className="h-auto px-0 text-muted-foreground" aria-label={`Why ${VERIFIER_NAMES[v]} verification failed`} onClick={onClick}>why?</Button>
);

/** Why a verification failed: the reason and what to do when quench knows, and forge's output. */
function FailureDialog({ job, onClose }: { job: VerifyJob; onClose(): void }) {
	const { openSettings } = useApp();
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2"><ShieldX className="size-4 text-destructive" /> {VERIFIER_NAMES[job.verifier]} verification failed</DialogTitle>
					<DialogDescription>{job.label} <Ver n={job.version} /></DialogDescription>
				</DialogHeader>
				{job.hint && <p className="text-sm">{job.hint}</p>}
				{(job.needsKey || job.manual) && (
					<div className="flex flex-wrap gap-2">
						{job.needsKey && <Button type="button" size="sm" onClick={() => { onClose(); openSettings(); }}><KeyRound /> Add an API key</Button>}
						{job.manual && (
							<Button asChild size="sm" variant="outline">
								<a href={job.manual} target="_blank" rel="noreferrer"><ExternalLink /> Verify on the explorer</a>
							</Button>
						)}
					</div>
				)}
				<div className="grid min-w-0 gap-1">
					<div className="flex items-center gap-1 text-xs text-muted-foreground">forge's output <CopyButton text={job.output} /></div>
					<pre className="max-h-72 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{job.output || "(nothing)"}</pre>
				</div>
			</DialogContent>
		</Dialog>
	);
}
