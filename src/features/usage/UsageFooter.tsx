import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Gauge, PowerOff } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { CliIcon } from "../devmode/CliIcon";
import { ContextMenu, type ContextMenuItem } from "../menu/ContextMenu";
import { formatDuration } from "../terminal/commandTimer";
import { AI_USAGE_SOURCES, cleanUsageSources, type AiUsageSource } from "../settings/settings";
import { refreshUsage, useAiUsage, USAGE_PROVIDER_NAMES, type UsageProvider, type UsageWindow } from "./aiUsage";

const NAMES = USAGE_PROVIDER_NAMES;
const ICONS: Record<UsageProvider, string> = { claude: "claude", codex: "codex", agy: "agy", opencodeGo: "opencode" };

/** One window per kind for the bar: of several model groups (Antigravity), the fullest. */
function fullestByKind(windows: UsageWindow[]): UsageWindow[] {
  const byKind = new Map<string, UsageWindow>();
  for (const w of windows) {
    const seen = byKind.get(w.kind);
    if (!seen || w.percent > seen.percent || (w.limited && !seen.limited)) byKind.set(w.kind, w);
  }
  return [...byKind.values()];
}

/** A reset time: the hour today, the day and hour later on. */
function resetTime(seconds: number, now = Date.now()): string {
  const date = new Date(seconds * 1000);
  const soon = seconds * 1000 - now < 20 * 3600 * 1000;
  return date.toLocaleString(undefined, soon ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** " <block>--full" at the limit, " <block>--high" from 80 %, else nothing. */
const levelOf = (block: string, w: UsageWindow) => (w.limited ? ` ${block}--full` : w.percent >= 80 ? ` ${block}--high` : "");

/** How long the pointer rests on the bar before the card opens, so passing over it does not flash it. */
const CARD_DELAY_MS = 150;

/**
 * The usage of one plan in the bar under a terminal: its 5-hour and weekly windows, every window in
 * detail (a bar, the percentage, when it resets) in a card while the pointer rests on it. A click
 * opens the bar's menu (`onMenu`).
 */
function UsageSegment({
  provider,
  active,
  onMenu,
  menuOpen,
}: {
  provider: UsageProvider;
  active: boolean;
  onMenu: (e: MouseEvent<HTMLButtonElement>) => void;
  menuOpen: boolean;
}) {
  const t = useT();
  const { usage, error, loading } = useAiUsage(provider, active);
  /** Where the card opens: above the button, its right edge on the button's. */
  const [card, setCard] = useState<{ right: number; bottom: number } | null>(null);
  const cardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const cancelCard = () => {
    if (cardTimer.current) clearTimeout(cardTimer.current);
    cardTimer.current = null;
  };
  useEffect(() => cancelCard, []);
  const showCard = (delay: number) => {
    cancelCard();
    cardTimer.current = setTimeout(() => {
      const rect = button.current?.getBoundingClientRect();
      if (rect) setCard({ right: Math.max(8, window.innerWidth - rect.right), bottom: window.innerHeight - rect.top + 6 });
    }, delay);
  };
  const hideCard = () => {
    cancelCard();
    setCard(null);
  };
  const name = NAMES[provider];
  const shown = fullestByKind(usage?.windows.filter((w) => w.kind !== "monthly") ?? []);
  const windowLabel = (w: UsageWindow) => t(`app.usage.${w.kind}`);

  const details = [
    t("app.usage.title", { provider: name }),
    ...(usage?.windows ?? []).map((w) =>
      [
        `${w.group ? `${w.group}: ` : ""}${t("app.usage.windowLine", { window: t(`app.usage.${w.kind}Name`), percent: Math.round(w.percent) })}`,
        w.resetsAt !== null ? t("app.usage.resets", { time: resetTime(w.resetsAt) }) : "",
        w.limited ? t("app.usage.limited") : "",
      ]
        .filter(Boolean)
        .join(" · "),
    ),
    error ?? "",
    t("app.usage.click"),
  ].filter(Boolean);

  return (
    <>
      <button
        type="button"
        className={`usage-footer${error ? " usage-footer--error" : ""}`}
        ref={button}
        aria-haspopup="menu"
        aria-label={details.join(". ")}
        // Keep the keyboard focus in the terminal.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          hideCard();
          onMenu(e);
        }}
        onMouseEnter={() => showCard(CARD_DELAY_MS)}
        onMouseLeave={hideCard}
        onFocus={() => showCard(0)}
        onBlur={hideCard}
      >
        <CliIcon cli={ICONS[provider]} size={12} />
        {shown.length > 0 ? (
          shown.map((w) => (
            <span key={w.kind} className={`usage-footer__window${levelOf("usage-footer__window", w)}`}>
              {windowLabel(w)} {Math.round(w.percent)}%
            </span>
          ))
        ) : (
          <span className="usage-footer__window usage-footer__window--empty">{loading ? "…" : "—"}</span>
        )}
      </button>
      {card &&
        !menuOpen &&
        createPortal(
          <div className="usage-card" role="tooltip" style={{ right: card.right, bottom: card.bottom }}>
            <div className="usage-card__head">
              <CliIcon cli={ICONS[provider]} size={14} />
              <span>{t("app.usage.title", { provider: name })}</span>
            </div>
            {(usage?.windows ?? []).map((w, i) => (
              <div key={`${w.group ?? ""}:${w.kind}:${i}`} className="usage-card__window">
                <div className="usage-card__row">
                  <span className="usage-card__name">
                    {w.group ? `${w.group} · ` : ""}
                    {t(`app.usage.${w.kind}Name`)}
                  </span>
                  <span className={`usage-card__percent${levelOf("usage-card__percent", w)}`}>
                    {Math.round(w.percent)}%
                  </span>
                </div>
                <div className="usage-card__track">
                  <div
                    className={`usage-card__fill${levelOf("usage-card__fill", w)}`}
                    style={{ width: `${Math.min(100, Math.max(0, Math.round(w.percent)))}%` }}
                  />
                </div>
                {(w.resetsAt !== null || w.limited) && (
                  <div className="usage-card__reset">
                    {w.limited ? `${t("app.usage.limited")} · ` : ""}
                    {w.resetsAt !== null
                      ? t("app.usage.resetsIn", {
                          duration: formatDuration(Math.max(0, w.resetsAt * 1000 - Date.now())),
                          time: resetTime(w.resetsAt),
                        })
                      : ""}
                  </div>
                )}
              </div>
            ))}
            {!usage && !error && <p className="usage-card__note">{loading ? "…" : "—"}</p>}
            {error && <p className="usage-card__note usage-card__note--error">{error}</p>}
            <p className="usage-card__hint">{t("app.usage.click")}</p>
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * The plan usages in the bar under a terminal, one after another (`providers`, see providersFor).
 * Clicking one opens a menu that ticks or unticks each usage to show (`sources`; it stays open to
 * change several) or reads them again. With none to show, an icon stays whose menu ticks more: an
 * "off" one with none ticked, else one saying no AI CLI runs here (Auto alone).
 */
export function UsageFooter({
  providers,
  sources,
  active,
  onChange,
}: {
  providers: readonly UsageProvider[];
  sources: readonly AiUsageSource[];
  /** Whether the bar is on screen: only then is the usage read. */
  active: boolean;
  onChange: (sources: AiUsageSource[]) => void;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const open = (e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.top });
  };
  const toggle = (source: AiUsageSource) =>
    onChange(cleanUsageSources(sources.includes(source) ? sources.filter((s) => s !== source) : [...sources, source]));
  const items: ContextMenuItem[] = [
    ...AI_USAGE_SOURCES.map((source) => ({
      label: `${sources.includes(source) ? "✓ " : ""}${source === "auto" ? t("app.usage.auto") : NAMES[source]}`,
      onSelect: () => toggle(source),
      keepOpen: true,
    })),
    ...(providers.length > 0
      ? [
          { separator: true as const },
          { label: t("app.usage.refresh"), onSelect: () => providers.forEach((provider) => void refreshUsage(provider, true)) },
        ]
      : []),
  ];

  return (
    <>
      {providers.length === 0 ? (
        // Nothing ticked (off), or Auto alone in a terminal running no AI CLI: an icon to tick more.
        <button
          type="button"
          className={`usage-footer${sources.length === 0 ? " usage-footer--off" : ""}`}
          aria-haspopup="menu"
          aria-label={t(sources.length === 0 ? "app.usage.offTitle" : "app.usage.noCli")}
          title={t(sources.length === 0 ? "app.usage.offTitle" : "app.usage.noCli")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={open}
        >
          {sources.length === 0 ? <PowerOff size={12} aria-hidden="true" /> : <Gauge size={12} aria-hidden="true" />}
        </button>
      ) : (
        providers.map((provider) => (
          <UsageSegment key={provider} provider={provider} active={active} onMenu={open} menuOpen={menu !== null} />
        ))
      )}
      {/* On the page, not in the bar: in the bar it would part the usage from the DEV button. */}
      {menu && createPortal(<ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />, document.body)}
    </>
  );
}
