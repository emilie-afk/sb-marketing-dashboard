// The figure workbooks' layout (which rows hold which figure) is private team configuration, read from the
// SCORECARD_LAYOUT server setting as JSON, or as "gz:" + base64 of gzipped JSON. It is never part of the repository.
// EXTRA_DAILY_CHANNELS (optional, JSON array of { scope, row, label }) adds daily-workbook channel rows without
// re-entering the whole layout, e.g. [{"scope":"channel:shop","row":"^Shop$","label":"Shop"}]. An extra
// entry with the same scope as a layout channel replaces it.
import { gunzipSync } from "node:zlib";
import { HttpError } from "./http";
import { layoutProblems, ScorecardLayout } from "../shared/scorecardParse";

let cached: { raw: string; extra: string; layout: ScorecardLayout } | null = null;

export function scorecardLayout(): ScorecardLayout {
  const raw = (process.env.SCORECARD_LAYOUT ?? "").trim();
  const extra = (process.env.EXTRA_DAILY_CHANNELS ?? "").trim();
  if (cached && cached.raw === raw && cached.extra === extra) return cached.layout;
  if (!raw) throw new HttpError(503, "misconfigured", "The figure layout is not configured.");
  let parsed: unknown;
  try {
    const text = raw.startsWith("gz:") ? gunzipSync(Buffer.from(raw.slice(3), "base64")).toString("utf8") : raw;
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(503, "misconfigured", "The figure layout setting could not be read.");
  }
  if (extra) {
    let add: unknown;
    try { add = JSON.parse(extra); } catch { throw new HttpError(503, "misconfigured", "The extra daily channels setting could not be read."); }
    if (!Array.isArray(add)) throw new HttpError(503, "misconfigured", "The extra daily channels setting must be a list.");
    const daily = (parsed as any)?.daily;
    if (daily && Array.isArray(daily.channels)) {
      const scopes = new Set(add.map((c: any) => c?.scope));
      daily.channels = [...daily.channels.filter((c: any) => !scopes.has(c?.scope)), ...add];
    }
  }
  const problems = layoutProblems(parsed);
  if (problems.length) throw new HttpError(503, "misconfigured", `The figure layout setting is incomplete (${problems.slice(0, 5).join(", ")}).`);
  cached = { raw, extra, layout: parsed as ScorecardLayout };
  return cached.layout;
}
