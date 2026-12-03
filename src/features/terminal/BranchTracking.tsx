import { useT } from "../../i18n/i18n";
import type { Tracking } from "./gitBranch";

/** `↑2 ↓1`: the non-zero counts only, ahead first; null level with the upstream or without one. */
export function trackingText(tracking: Tracking | null | undefined): string | null {
  if (!tracking) return null;
  const parts: string[] = [];
  if (tracking.ahead > 0) parts.push(`↑${tracking.ahead}`);
  if (tracking.behind > 0) parts.push(`↓${tracking.behind}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * How many commits a branch is ahead (↑, not pushed yet) and behind (↓, not pulled yet) its
 * upstream, shown next to the branch; nothing when it has no upstream or is level with it.
 */
export function BranchTracking({ tracking }: { tracking: Tracking | null | undefined }) {
  const t = useT();
  const text = trackingText(tracking);
  if (!text || !tracking) return null;
  const label = t("app.tabs.tracking", { ahead: tracking.ahead, behind: tracking.behind });
  return (
    <span className="branch-tracking" title={label} aria-label={label}>
      {text}
    </span>
  );
}
