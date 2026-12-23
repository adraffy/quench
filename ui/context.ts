import { createContext, useContext } from "react";
import type { Address } from "viem";
import type { Heartbeat } from "./hooks/useHeartbeat.ts";
import type { Refill } from "./lib/reuse.ts";
import type { Candidates, ContractInfo, Deployment, KeyCheck, KeyKind, OutStatus, PendingDeploy, Price, Session, Settings, Verifier, VerifyJob } from "./api.ts";

export type AppCtx = {
	session: Session;
	contracts: ContractInfo[];
	deployments: Deployment[];
	jobs: VerifyJob[];
	/** deployments sent but not yet recorded (and recently finished ones), tracked by the server */
	pending: PendingDeploy[];
	trackPending(entry: PendingDeploy): void;
	/** finished pending entries the user has dismissed ("Deploy another") */
	dismissed: ReadonlySet<string>;
	dismiss(id: string): void;
	price?: Price;
	settings?: Settings;
	/** bumps whenever deployments change */
	refreshKey: number;
	/** out/ vs the build quench loaded, from the heartbeat */
	out?: OutStatus;
	/** whether quench answers the heartbeat */
	beat: Heartbeat;
	rebuild(): Promise<void>;
	refreshDeployments(): Promise<void>;
	/** reload verification jobs (some are started by the server) */
	refreshJobs(): void;
	verify(d: { label: string; version: number }, v: Verifier): void;
	candidates(internalType: string): Promise<Candidates>;
	/** save; resolves with how each new key checked out (one that doesn't work is an error) */
	saveSettings(patch: { etherscanKey?: string | null; blockscoutKey?: string | null; showPrices?: boolean; explorer?: Settings["explorer"] }): Promise<Partial<Record<KeyKind, KeyCheck>>>;
	openSettings(): void;
	/** open a contract in Deploy, its form filled with this (the rest of the form stays) */
	fillForm(contract: string, fill: Refill): void;
	explorer(kind: "address" | "tx", v: Address | string): string | undefined;
};

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
	const ctx = useContext(AppContext);
	if (!ctx) throw new Error("no AppContext");
	return ctx;
}
