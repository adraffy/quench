// A deployment's details: the arguments it was deployed with (to copy, or to fill the Deploy form
// with), and the rest of its record.

import { CornerUpLeft, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Deployment, DeploymentDetails, RecordedArgs } from "../api.ts";
import { api } from "../api.ts";
import { useApp } from "../context.ts";
import { compilerLabel, fmtNative } from "../lib/format.ts";
import { refill } from "../lib/reuse.ts";
import { cn } from "../lib/utils.ts";
import type { Known } from "./Args.tsx";
import { ArgsTable, KnownChip, knownRecords } from "./Args.tsx";
import { ContractIcon, CopyButton, Hex, Row, ShowFile, Ver } from "./common.tsx";
import { Section } from "./Section.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.tsx";

export function DeploymentDialog({ d, library, onClose }: { d: Deployment; library?: boolean; onClose(): void }) {
	const { session, contracts, deployments, fillForm } = useApp();
	const [details, setDetails] = useState<DeploymentDetails>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		api<DeploymentDetails>(`/api/deployment?label=${encodeURIComponent(d.label)}&version=${d.version}`).then(setDetails, (e) => setError((e as Error).message));
	}, [d.label, d.version]);
	const known = useMemo(() => knownRecords(deployments), [deployments]);
	// a plan's page has no Deploy tab to fill
	const again = details && !session.script ? refill(d, details, contracts, deployments) : undefined;
	const use = again && (
		<Button
			size="xs"
			variant="outline"
			disabled={"why" in again}
			title={"why" in again ? again.why : `open ${again.contract.name} in Deploy with these filled in`}
			onClick={() => {
				if ("why" in again) return;
				fillForm(again.contract.id, again.fill);
				onClose();
			}}
		>
			<CornerUpLeft /> Use these arguments
		</Button>
	);
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="flex max-h-[85vh] flex-col gap-3 sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle className="flex flex-wrap items-center gap-2">
						<ContractIcon library={library} className="size-4" />
						<span>{d.label} <Ver n={d.version} /></span>
						<span className="font-mono text-xs font-normal break-all text-muted-foreground">{d.artifact}</span>
					</DialogTitle>
					<DialogDescription className="sr-only">How {d.label} v{d.version} was deployed</DialogDescription>
				</DialogHeader>
				<div className="-mx-1 grid min-h-0 gap-4 overflow-y-auto px-1 pb-1">
					{error ? (
						<p className="text-sm text-destructive">{error}</p>
					) : !details ? (
						<p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading…</p>
					) : (
						<>
							{details.initializer && (
								<Section title="Initializer">
									<Arguments of={details.initializer} known={known} copy="Copy calldata" use={use}>
										{details.initializer.signature ? (
											<p className="mb-2 font-mono text-xs break-all">{details.initializer.signature}</p>
										) : (
											<p className="text-xs text-muted-foreground">A call to a function that isn't in the implementation's ABI.</p>
										)}
									</Arguments>
								</Section>
							)}
							<Section title={d.proxy ? "Proxy's constructor" : "Constructor"}>
								{details.ctor ? (
									<Arguments of={details.ctor} known={known} copy="Copy encoded" use={!d.proxy && use}>
										{!details.ctor.args.length && <p className="text-xs text-muted-foreground">No arguments.</p>}
									</Arguments>
								) : (
									<p className="text-xs text-muted-foreground">Its arguments aren't known: the transaction that created it wasn't found when it was imported.</p>
								)}
							</Section>
						</>
					)}
					<Section title="Record">
						<div className="grid gap-1.5">
							<Row wide label="Address"><Hex value={d.address} /></Row>
							{d.proxy && <Row wide label="Points at"><Named address={d.proxy.implementation} known={known} /></Row>}
							{(d.upgrades ?? []).map((u) => (
								<Row wide key={u.transactionHash} label="Upgraded">
									<span className="flex flex-wrap items-center gap-x-1.5">
										{new Date(u.timestamp).toLocaleString()} to {u.implementationLabel ? <span>{u.implementationLabel} <Ver n={u.implementationVersion!} /></span> : <Hex value={u.to} short />}
										{u.call && <span>calling <span className="font-mono text-xs break-all">{u.call}</span></span>}
										<Hex value={u.transactionHash} kind="tx" short />
									</span>
								</Row>
							))}
							<Row wide label="Deployed">{d.timestamp ? new Date(d.timestamp).toLocaleString() : "unknown"}{d.block > 0 && <span className="text-muted-foreground"> · block {d.block}</span>}</Row>
							{d.deployer && <Row wide label="Deployer"><Hex value={d.deployer} /></Row>}
							{d.transactionHash && <Row wide label="Transaction"><Hex value={d.transactionHash} kind="tx" /></Row>}
							{d.method && <Row wide label="Method">{d.method.toUpperCase()}</Row>}
							{d.method === "create2" && details?.salt && <Row wide label="Salt"><Hash value={details.salt} /></Row>}
							{details?.value && <Row wide label="Value"><span className="text-mint">{fmtNative(details.value, session.chain.nativeCurrency.symbol)}</span></Row>}
							{Object.entries(d.libraries ?? {}).map(([name, address]) => (
								<Row wide key={name} label={name.split(":").at(-1)}><Named address={address} known={known} /></Row>
							))}
							{d.compiler && <Row wide label="Compiler"><span title={d.compiler}>{compilerLabel(d.compiler)}</span></Row>}
							<Row wide label="File">
								<span className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs break-all">{d.file}</span> <ShowFile path={d.file} /></span>
							</Row>
						</div>
					</Section>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** A list of arguments, and what to do with them. */
function Arguments({ of, known, copy, use, children }: { of: RecordedArgs; known: Known; copy: string; use?: React.ReactNode; children?: React.ReactNode }) {
	return (
		<div className="text-xs">
			{children}
			<ArgsTable params={of.params} args={of.args} known={known} />
			{(use || of.encoded !== "0x") && (
				<div className="mt-3 flex flex-wrap items-center gap-2">
					{use}
					{of.encoded !== "0x" && <CopyButton text={of.encoded} label={copy} title="copy as ABI-encoded hex" className={cn(!use && "-ml-2")} />}
				</div>
			)}
		</div>
	);
}

/** An address with the name of its record. */
function Named({ address, known }: { address: string; known: Known }) {
	const record = known.get(address.toLowerCase());
	return <span className="flex flex-wrap items-center"><Hex value={address} />{record && <KnownChip address={address} record={record} />}</span>;
}

/** A hash that isn't a transaction: nothing to open in the explorer. */
const Hash = ({ value }: { value: string }) => <span className="inline-flex min-w-0 items-center gap-0.5"><span className="font-mono text-xs break-all">{value}</span><CopyButton text={value} /></span>;
