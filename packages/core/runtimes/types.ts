// Derived "health" type for runtimes — the user-facing state we display
// in lists, cards, and tooltips. The raw server field is binary (online /
// offline + last_seen_at); this enum splits the offline state into three
// time-bucketed flavors so users can tell "just lost" from "long gone".

export type RuntimeHealth =
  | "online" // green — within heartbeat threshold
  | "recently_lost" // amber — offline < 5 minutes (likely transient)
  | "offline" // grey — offline 5 minutes ~ 6 days
  | "long_offline"; // destructive — offline beyond 6 days

export type RuntimeFailoverReason =
  | "runtime_offline"
  | "consecutive_failures";

export interface RuntimeFailoverRecommendation {
  id: string;
  name: string;
  provider: string;
  same_provider: boolean;
}

export interface RuntimeFailoverAdvisory {
  runtime_id: string;
  runtime_name: string;
  provider: string;
  status: string;
  reason: RuntimeFailoverReason;
  consecutive_failures: number;
  threshold: number;
  recommended: RuntimeFailoverRecommendation | null;
  candidates: RuntimeFailoverRecommendation[];
}

export interface RuntimeFailoverAdvisoryResponse {
  threshold: number;
  total_runtimes: number;
  online_runtimes: number;
  offline_runtimes: number;
  affected_runtimes: number;
  advisories: RuntimeFailoverAdvisory[];
}
