/**
 * R13 (PRD slice 14): the status HUD of an embedded remote desktop.
 *
 * A small panel over the top-left corner of the pane (a chip the pointer never reaches) that
 * shows what the pane and the session measured: the connection state, which path the picture
 * travels (A, decoded on the GPU, or B, decoded in Rust), the EGFX capability version and codec the
 * server confirmed, the frames presented per second, the decode time, the frame's round trip, and
 * whether the decode is hardware accelerated. Anything not measured shows a dash, never a guess.
 *
 * It is toggled from the tab menu and the command palette (R13: "toggleable").
 */
import { useT } from "../../i18n/i18n";
import type { AppKey } from "../../i18n/catalogs";
import {
  DECODING,
  formatMilliseconds,
  formatRate,
  HUD_PATH,
  HUD_UNKNOWN,
  type Decoding,
  type HudPath,
  type RdpSessionStats,
} from "./rdpStats";
import type { RdpTabStatus } from "./rdpSession";

/** Everything the HUD shows; the pane fills it in, the backend's part coming from `rdp_stats`. */
export interface RdpHudValues {
  /** The connection state, in the tab's own words (`rdp.tab.*`). */
  state: RdpTabStatus["state"];
  /** R12: the attempt a lost connection is on, for the state's own words. */
  attempt?: number;
  path: HudPath;
  capabilityVersion: string | null;
  codec: string | null;
  fps: number | null;
  decodeMs: number | null;
  /** The frame's round trip, or null when this path does not measure one. */
  roundTripMs: number | null;
  decoding: Decoding;
}

/** The measurements of a poll whose fields are all missing: nothing was measured yet. */
export const NO_STATS: RdpSessionStats = {
  capabilityVersion: null,
  codec: null,
  roundTripMs: null,
  decodeMs: null,
};

/** The i18n key of every codec the session can report (a newer one shows as its own token). */
const CODEC_KEY: Record<string, AppKey> = {
  avc420: "rdp.hud.codecs.avc420",
  avc444: "rdp.hud.codecs.avc444",
  clearCodec: "rdp.hud.codecs.clearCodec",
  planar: "rdp.hud.codecs.planar",
  remoteFx: "rdp.hud.codecs.remoteFx",
  alpha: "rdp.hud.codecs.alpha",
  uncompressed: "rdp.hud.codecs.uncompressed",
  legacy: "rdp.hud.codecs.legacy",
};

/** The codec's name in the user's language; a code this version does not know shows as itself. */
function codecText(t: ReturnType<typeof useT>, codec: string | null): string {
  if (!codec) return HUD_UNKNOWN;
  const key = CODEC_KEY[codec];
  return key ? t(key) : codec;
}

/** The path's name: A decodes on the GPU, B in Rust. */
function pathText(t: ReturnType<typeof useT>, path: HudPath): string {
  return t(path === HUD_PATH.A ? "rdp.hud.pathA" : "rdp.hud.pathB");
}

function decodingText(t: ReturnType<typeof useT>, decoding: Decoding): string {
  switch (decoding) {
    case DECODING.HARDWARE:
      return t("rdp.hud.hardwareYes");
    case DECODING.SOFTWARE:
      return t("rdp.hud.hardwareNo");
    default:
      return t("rdp.hud.hardwareUnknown");
  }
}

/** One row of the HUD. */
function Row({ name, value }: { name: string; value: string }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </>
  );
}

export function RdpStatusHud({ values }: { values: RdpHudValues }) {
  const t = useT();
  return (
    <div className="rdp-hud" role="status" aria-label={t("rdp.hud.title")} data-rdp-hud={values.path}>
      <p className="rdp-hud__title">{t("rdp.hud.title")}</p>
      <dl className="rdp-hud__values">
        <Row
          name={t("rdp.hud.state")}
          value={
            values.state === "reconnecting"
              ? t("rdp.tab.reconnecting", { attempt: values.attempt ?? 1 })
              : t(`rdp.tab.${values.state}`)
          }
        />
        <Row name={t("rdp.hud.path")} value={pathText(t, values.path)} />
        <Row name={t("rdp.hud.capability")} value={values.capabilityVersion ?? HUD_UNKNOWN} />
        <Row name={t("rdp.hud.codec")} value={codecText(t, values.codec)} />
        <Row name={t("rdp.hud.fps")} value={formatRate(values.fps)} />
        <Row name={t("rdp.hud.decode")} value={formatMilliseconds(values.decodeMs)} />
        <Row name={t("rdp.hud.roundTrip")} value={formatMilliseconds(values.roundTripMs)} />
        <Row name={t("rdp.hud.hardware")} value={decodingText(t, values.decoding)} />
      </dl>
    </div>
  );
}
