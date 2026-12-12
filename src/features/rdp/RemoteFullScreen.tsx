/**
 * T27 (L95): full screen for an embedded remote desktop pane, RDP's and VNC's alike.
 *
 * - {@link useRemoteFullScreen} owns the state: the window goes full screen while a connected,
 *   active pane is, and comes back when the pane leaves it any way at all -- Exit, Ctrl+Alt+Enter,
 *   Escape while the keyboard is not captured, the window manager, the tab going away, the session
 *   ending or reconnecting. The window is never left stuck in full screen.
 * - Nothing enters it from inside the pane: the tab's small Full screen button (`TabBar.tsx`), the
 *   tab menu, the palette and Ctrl+Alt+Enter do, so nothing is ever drawn over the remote desktop
 *   (its windows' own buttons stay reachable, as in mstsc and Remmina).
 * - {@link RemoteFullScreenBar} is the connection bar: a small handle stays at the middle of the
 *   window's top edge, and only when the pointer rests on it for {@link FULL_SCREEN_BAR_REVEAL_MS}
 *   does the bar slide down with the connection's address, Exit full screen, Ctrl+Alt+Del and
 *   Disconnect; it hides again a moment after the pointer leaves it. The rest of the top edge is the
 *   remote's (a remote browser's tabs stay usable). While the bar shows, the pointer is the bar's:
 *   nothing reaches the remote.
 *
 * The pane itself covers the window with CSS (`.rdp-pane--fullscreen`): nothing is remounted, so the
 * session's canvas, its keyboard capture and its socket stay as they are, and the pane's own resize
 * rules (RDP's `fit`, VNC's `remote`) follow the new size as they follow any other.
 */
import { useEffect, useRef, useState } from "react";
import { Keyboard, Minimize, Monitor, Unplug } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useT } from "../../i18n/i18n";
import type { KeyLike } from "./keyboardCapture";

/** The keys of the full screen chord, with Ctrl and Alt (as mstsc's Ctrl+Alt+Break/Enter). */
export const FULL_SCREEN_CODES: readonly string[] = ["Enter", "NumpadEnter"];
/** How long the pointer rests on the top edge's handle before the connection bar shows. */
export const FULL_SCREEN_BAR_REVEAL_MS = 1000;
/** How long the connection bar stays after the pointer left it. */
export const FULL_SCREEN_BAR_HIDE_MS = 1200;

/** Whether a key event is Ctrl+Alt+Enter, the chord that enters and leaves full screen. */
export function isFullScreenChord(event: Pick<KeyLike, "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): boolean {
  return event.ctrlKey && event.altKey && !event.shiftKey && !event.metaKey && FULL_SCREEN_CODES.includes(event.code);
}

/** Puts the Tauri window in full screen or takes it out; outside Tauri (tests) nothing happens. */
export async function setWindowFullScreen(on: boolean): Promise<void> {
  try {
    await getCurrentWindow().setFullscreen(on);
  } catch {
    // No window to change (outside Tauri), or the platform refused: the pane still covers it.
  }
}

export interface RemoteFullScreenOptions {
  /** Whether the app wants this pane in full screen; absent, the pane keeps its own state. */
  fullScreen?: boolean;
  /** Asks the app to enter or leave full screen (only one pane can be in it at a time). */
  onFullScreenChange?: (on: boolean) => void;
  /** Whether the pane can be in full screen now: its tab is the active one and it is connected. */
  available: boolean;
}

export interface RemoteFullScreen {
  /** Whether the pane covers the window now. */
  on: boolean;
  /** Enters or leaves full screen. */
  set(on: boolean): void;
  /** Ctrl+Alt+Enter: enters full screen, or leaves it. */
  toggle(): void;
}

/** The full screen state of one pane, and everything that ends it (see the module's comment). */
export function useRemoteFullScreen({ fullScreen, onFullScreenChange, available }: RemoteFullScreenOptions): RemoteFullScreen {
  const [own, setOwn] = useState(false);
  const wanted = fullScreen ?? own;
  const on = wanted && available;
  const set = (next: boolean) => {
    if (onFullScreenChange) onFullScreenChange(next);
    else setOwn(next);
  };
  /** What the listeners below call: always the latest render's. */
  const setNow = useRef(set);
  setNow.current = set;
  const onNow = useRef(on);
  onNow.current = on;

  // A pane that is no longer available (another tab, the session ended, lost or reconnecting)
  // leaves full screen: entering again is the user's choice.
  useEffect(() => {
    if (wanted && !available) setNow.current(false);
  }, [wanted, available]);

  // The window follows the pane, and comes back however the pane leaves (its unmount included).
  // The window manager may take the window out of full screen itself (its own shortcut, a
  // workspace switch): once the window was seen in full screen, a resize that finds it out of it
  // leaves full screen here too.
  useEffect(() => {
    if (!on) return;
    let live = true;
    let stop: (() => void) | undefined;
    void setWindowFullScreen(true).then(async () => {
      if (!live) return;
      try {
        const window = getCurrentWindow();
        let seen = await window.isFullscreen();
        const unlisten = await window.onResized(() => {
          void window
            .isFullscreen()
            .then((full) => {
              if (!live) return;
              if (full) seen = true;
              else if (seen) setNow.current(false);
            })
            .catch(() => {});
        });
        if (live) stop = unlisten;
        else unlisten();
      } catch {
        // Outside Tauri: no window manager to follow.
      }
    });
    return () => {
      live = false;
      stop?.();
      void setWindowFullScreen(false);
    };
  }, [on]);

  // Ctrl+Alt+Enter while the keyboard is not captured (a captured pane handles it before the
  // remote sees it), and Escape, which leaves full screen while the keyboard is not captured: a
  // captured pane stops its keys before they reach the window.
  useEffect(() => {
    if (!available) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isFullScreenChord(event)) {
        event.preventDefault();
        setNow.current(!onNow.current);
        return;
      }
      if (event.key === "Escape" && onNow.current) setNow.current(false);
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [available]);

  return { on, set, toggle: () => set(!on) };
}

interface RemoteFullScreenBarProps {
  /** The connection's name or address, shown in the bar. */
  label: string;
  onExit: () => void;
  onDisconnect: () => void;
  /** Sends Ctrl+Alt+Del; absent (a view-only VNC session), the bar does not offer it. */
  onCtrlAltDel?: () => void;
  /** Whether the bar shows: while it does, the pane sends no pointer input to the remote. */
  onOpenChange?: (open: boolean) => void;
}

/** The connection bar of a pane in full screen (see the module's comment). */
export function RemoteFullScreenBar({ label, onExit, onDisconnect, onCtrlAltDel, onOpenChange }: RemoteFullScreenBarProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const openNow = useRef(false);
  /** Whether the pointer (or the keyboard focus) is on the bar or its handle: it stays while it is. */
  const holding = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reveal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onOpenChangeNow = useRef(onOpenChange);
  onOpenChangeNow.current = onOpenChange;

  const show = (next: boolean) => {
    if (openNow.current === next) return;
    openNow.current = next;
    setOpen(next);
    onOpenChangeNow.current?.(next);
  };
  const keep = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  const hideSoon = () => {
    if (!openNow.current || timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      show(false);
    }, FULL_SCREEN_BAR_HIDE_MS);
  };

  const cancelReveal = () => {
    clearTimeout(reveal.current);
    reveal.current = undefined;
  };

  // The pointer anywhere else (the top edge included) only hides an open bar: it never shows it.
  useEffect(() => {
    const onMove = () => {
      if (!holding.current) hideSoon();
    };
    globalThis.addEventListener("mousemove", onMove);
    return () => {
      globalThis.removeEventListener("mousemove", onMove);
      clearTimeout(timer.current);
      clearTimeout(reveal.current);
      // The pane is out of full screen: its pointer is the remote's again.
      if (openNow.current) onOpenChangeNow.current?.(false);
    };
    // The handlers read refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hold = () => {
    holding.current = true;
    keep();
  };
  const letGo = () => {
    holding.current = false;
    hideSoon();
  };
  /** The pointer on the handle: the bar shows once it has rested there long enough. */
  const enterHandle = () => {
    hold();
    if (openNow.current || reveal.current !== undefined) return;
    reveal.current = setTimeout(() => {
      reveal.current = undefined;
      show(true);
    }, FULL_SCREEN_BAR_REVEAL_MS);
  };
  const leaveHandle = () => {
    cancelReveal();
    letGo();
  };
  /** A click on the handle shows the bar at once. */
  const clickHandle = () => {
    cancelReveal();
    hold();
    show(true);
  };
  /** The handle's own pointer input never reaches the remote under it. */
  const swallow = (event: { stopPropagation(): void; preventDefault(): void }) => {
    event.stopPropagation();
    event.preventDefault();
  };

  return (
    <>
      {/* While the bar shows, this takes the pointer: nothing reaches the remote under it. */}
      {open && <div className="remote-fullscreen__shield" aria-hidden="true" />}
      {/* The only way the pointer brings the bar: resting here, not anywhere on the top edge. */}
      <div
        className="remote-fullscreen__handle"
        aria-hidden="true"
        onMouseEnter={enterHandle}
        onMouseLeave={leaveHandle}
        onPointerDown={swallow}
        onPointerUp={swallow}
        onMouseDown={swallow}
        onMouseUp={swallow}
        onClick={(event) => {
          swallow(event);
          clickHandle();
        }}
      />
      <div
        className={open ? "remote-fullscreen__bar remote-fullscreen__bar--open" : "remote-fullscreen__bar"}
        role="toolbar"
        aria-label={t("rdp.fullScreen.bar")}
        aria-hidden={!open}
        inert={!open}
        onMouseEnter={hold}
        onMouseLeave={letGo}
        onFocus={hold}
        onBlur={letGo}
      >
        <span className="remote-fullscreen__label" title={label}>
          <Monitor size={14} aria-hidden="true" />
          <span className="remote-fullscreen__address" dir="auto">
            {label}
          </span>
        </span>
        <span className="remote-fullscreen__divider" aria-hidden="true" />
        <button
          type="button"
          className="remote-fullscreen__action"
          title={t("rdp.fullScreen.exitHint")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onExit}
        >
          <Minimize size={14} aria-hidden="true" />
          <span>{t("rdp.fullScreen.exit")}</span>
        </button>
        {onCtrlAltDel && (
          <button
            type="button"
            className="remote-fullscreen__action"
            title={t("rdp.fullScreen.ctrlAltDelHint")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onCtrlAltDel}
          >
            <Keyboard size={14} aria-hidden="true" />
            <span>{t("rdp.fullScreen.ctrlAltDel")}</span>
          </button>
        )}
        <button
          type="button"
          className="remote-fullscreen__action remote-fullscreen__action--danger"
          title={t("rdp.fullScreen.disconnectHint")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDisconnect}
        >
          <Unplug size={14} aria-hidden="true" />
          <span>{t("rdp.fullScreen.disconnect")}</span>
        </button>
      </div>
    </>
  );
}
