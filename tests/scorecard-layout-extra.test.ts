import { describe, it, expect, afterEach } from "vitest";
import { scorecardLayout } from "../server/scorecardLayout";
import { scorecardLayout as fixture } from "./fixtures/synthetic";

const saved = { layout: process.env.SCORECARD_LAYOUT, extra: process.env.EXTRA_DAILY_CHANNELS };
afterEach(() => { process.env.SCORECARD_LAYOUT = saved.layout; if (saved.extra === undefined) delete process.env.EXTRA_DAILY_CHANNELS; else process.env.EXTRA_DAILY_CHANNELS = saved.extra; });

describe("extra daily channels", () => {
  it("adds a channel row to the layout without changing the layout setting", () => {
    process.env.SCORECARD_LAYOUT = JSON.stringify(fixture);
    process.env.EXTRA_DAILY_CHANNELS = JSON.stringify([{ scope: "channel:newshop", row: "^New Shop$", label: "New Shop" }]);
    const ch = scorecardLayout().daily.channels;
    expect(ch.length).toBe((fixture as any).daily.channels.length + 1);
    expect(ch.at(-1)).toEqual({ scope: "channel:newshop", row: "^New Shop$", label: "New Shop" });
  });
  it("replaces a layout channel with the same scope", () => {
    process.env.SCORECARD_LAYOUT = JSON.stringify(fixture);
    const first = (fixture as any).daily.channels[0];
    process.env.EXTRA_DAILY_CHANNELS = JSON.stringify([{ ...first, label: "Renamed" }]);
    const ch = scorecardLayout().daily.channels;
    expect(ch.length).toBe((fixture as any).daily.channels.length);
    expect(ch.filter((c) => c.scope === first.scope)).toEqual([{ ...first, label: "Renamed" }]);
  });
  it("refuses an unreadable or incomplete extra setting", () => {
    process.env.SCORECARD_LAYOUT = JSON.stringify(fixture);
    process.env.EXTRA_DAILY_CHANNELS = "not json";
    expect(() => scorecardLayout()).toThrow(/extra daily channels/);
    process.env.EXTRA_DAILY_CHANNELS = JSON.stringify([{ scope: "channel:x", row: "(", label: "X" }]);
    expect(() => scorecardLayout()).toThrow(/incomplete/);
  });
  it("is unchanged when the extra setting is empty", () => {
    process.env.SCORECARD_LAYOUT = JSON.stringify(fixture);
    delete process.env.EXTRA_DAILY_CHANNELS;
    expect(scorecardLayout().daily.channels).toEqual((fixture as any).daily.channels);
  });
});
