import { manifest, output, renderLayouts } from "./generate-tyre-layouts.ts";
import { tyreLayouts } from "../../supabase/functions/simhub-ingest-v3/tyreLayouts.generated.ts";

Deno.test("tyre layouts match unique nonempty manifest configs exactly", async () => {
  const { tracks, count } = JSON.parse(await Deno.readTextFile(manifest)) as {
    tracks: { trackId: number; configName: string }[];
    count: number;
  };
  if (tracks.length !== count || await Deno.readTextFile(output) !== renderLayouts(tracks)) {
    throw new Error("Incomplete manifest or stale tyre layout module");
  }
  const unique = tracks.filter(t => t.configName.trim() && tracks.filter(x => x.trackId === t.trackId).length === 1);
  if (tyreLayouts.size !== unique.length || unique.some(t => tyreLayouts.get(t.trackId) !== t.configName)) {
    throw new Error("Layout coverage mismatch");
  }
});

Deno.test("duplicate IDs stay excluded regardless of order or config validity", () => {
  const valid = [{ trackId: 9, configName: "B" }, { trackId: 8, configName: "B" }];
  const rows = [
    ...valid,
    ...["A", "B", "A"].map(configName => ({ trackId: 1, configName })),
    ...["A", ""].map(configName => ({ trackId: 2, configName })),
    ...["A", "A"].map(configName => ({ trackId: 3, configName })),
    ...[null, 1, " ", "x".repeat(121)].map((configName, i) => ({ trackId: i + 4, configName })),
    ...[0, -1, 1.5, 2147483648].map(trackId => ({ trackId, configName: "A" })),
  ];
  const expected = renderLayouts(valid);
  if (renderLayouts(rows) !== expected || renderLayouts(rows.reverse()) !== expected) {
    throw new Error("Unsafe or order-dependent layout selection");
  }
});
