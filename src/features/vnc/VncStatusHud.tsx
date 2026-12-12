/**
 * V6 (R14): the status HUD of an embedded VNC desktop.
 *
 * The same chip RDP's pane shows (`RdpStatusHud`): a small panel in the top-left corner the pointer
 * never reaches, with what the session and the pane measured — the encoding of the last rectangle,
 * the quality level the tab chose and the one in force, the frames presented per second, the
 * throughput the auto controller measured, the round trip of a fence, the decode time and the
 * compositor path (V11: the GPU one while Open H.264 is decoded with WebCodecs) — and R14's
 * **Server-bound** badge when the server, not the link, is what holds the updates back. Anything not measured shows a dash, never a guess.
 *
 * It is toggled from the tab menu and the command palette, and the pane measures what only it can
 * (the frames it presented) only while it is open.
 */
import { useT } from "../../i18n/i18n";
import type { AppKey } from "../../i18n/catalogs";
import { formatMilliseconds, formatRate, HUD_UNKNOWN } from "../rdp/rdpStats";
import { formatThroughput, qualityName } from "./vncStats";

/** Everything the HUD shows; the pane fills it in from `vnc_stats` and its own counters. */
export interface VncHudValues {
  /** The encoding of the last rectangle that painted, or null before the first one. */
  encoding: string | null;
  /** The quality mode the tab chose (`auto` while the link is measured). */
  quality: string;
  /** The level in force. */
  level: string;
  fps: number | null;
  throughputBps: number | null;
  roundTripMs: number | null;
  decodeMs: number | null;
  serverBound: boolean;
  /** V11 (R9a): the pane composites on the GPU (RDP's Path A, H.264 decoded with WebCodecs). */
  gpu?: boolean;
}

/** The i18n key of every encoding the session reports (a newer one shows as its own token). */
const ENCODING_KEY: Record<string, AppKey> = {
  raw: "vnc.hud.encodings.raw",
  copyRect: "vnc.hud.encodings.copyRect",
  tight: "vnc.hud.encodings.tight",
  tightJpeg: "vnc.hud.encodings.tightJpeg",
  zrle: "vnc.hud.encodings.zrle",
  hextile: "vnc.hud.encodings.hextile",
  h264: "vnc.hud.encodings.h264",
};

/** One row of the HUD. */
function Row({ name, value }: { name: string; value: string }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </>
  );
}

export function VncStatusHud({ values }: { values: VncHudValues }) {
  const t = useT();
  const encoding = values.encoding ? (ENCODING_KEY[values.encoding] ? t(ENCODING_KEY[values.encoding]) : values.encoding) : HUD_UNKNOWN;
  return (
    <div className="rdp-hud vnc-hud" role="status" aria-label={t("rdp.hud.title")} data-vnc-hud={values.serverBound ? "server" : "client"}>
      <p className="rdp-hud__title">{t("rdp.hud.title")}</p>
      <dl className="rdp-hud__values">
        <Row name={t("vnc.hud.encoding")} value={encoding} />
        <Row name={t("vnc.hud.quality")} value={qualityName(t, values.quality)} />
        <Row name={t("vnc.hud.level")} value={qualityName(t, values.level)} />
        <Row name={t("rdp.hud.fps")} value={formatRate(values.fps)} />
        <Row name={t("vnc.hud.throughput")} value={formatThroughput(values.throughputBps)} />
        <Row name={t("rdp.hud.roundTrip")} value={formatMilliseconds(values.roundTripMs)} />
        <Row name={t("rdp.hud.decode")} value={formatMilliseconds(values.decodeMs)} />
        <Row name={t("vnc.hud.compositor")} value={t(values.gpu ? "vnc.hud.compositorGpu" : "vnc.hud.compositorMain")} />
      </dl>
      {values.serverBound && <p className="vnc-hud__server-bound">{t("vnc.hud.serverBound")}</p>}
    </div>
  );
}
