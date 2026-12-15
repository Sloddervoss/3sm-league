// Local fixture only: use the very same routes, readers and roles as the browser matrix.
import { readFile, writeFile, unlink } from "node:fs/promises";
const file = new URL(`./.pitwall-access-${process.pid}.mjs`, import.meta.url);
let harness = await readFile(new URL("./pitwall-release.mjs", import.meta.url), "utf8");
function inject(before, after) {
  if (!harness.includes(before)) throw Error(`Missing QA hook: ${before}`);
  harness = harness.replace(before, () => after);
}
inject('if (route.id === "personal" && new URL', 'if ((route.id === "personal" || args.has("member")) && new URL');
inject('    if (route.beforeMarker) await route.beforeMarker(page);', `
    if (args.has("member") && ["admin", "classic"].includes(route.id)) {
      await page.getByText("GEEN TOEGANG", {exact:true}).waitFor({timeout:15000});
      const privateCalls = dataRequests.filter(url => /get_simhub_device_details|get_simhub_fleet|pitwall_sandbox/.test(url));
      const privateDom = await page.evaluate(() => /Vincent QA|3SM QA Team/.test(document.body.textContent));
      cell.access = { privateCalls:privateCalls.length, privateDom };
      cell.ok = !privateCalls.length && !privateDom;
      return cell;
    }
    if (route.beforeMarker) await route.beforeMarker(page);`);
inject('  let mode = "live";', `
  const teamRequests = [];
  page.on("request", req => {
    if (req.url().endsWith("/rpc/get_pitwall_data") && req.method() === "POST") teamRequests.push(req.postDataJSON().p_team_id);
  });
  let mode = "live";`);
inject('if (table === "endurance_registrations") return [];', `if (table === "endurance_registrations") return args.has("member") ? [
  { id: "qa-entry", event_id: EVENT_ID, user_id: USER_ID, status: "confirmed", registered_at: nowIso() }
] : [];`);
inject('return capabilities;', 'return args.has("member") ? [{ ...capabilities[0], can_manage_events: false, can_manage_devices: false }] : capabilities;');
inject('root: ROOT,', 'root: ROOT, cacheDir: path.join(process.env.TMPDIR, "pitwall-access-cache"),');
// Inspect only the isolated dev server's query client; never expose it in the application.
inject("plugins: [dropColorMixFallback(), react()]", `plugins: [dropColorMixFallback(), react(), {
  name: "qa-cache-observer", enforce: "pre", transform(code, id) {
    if (id.endsWith("/src/App.tsx")) return code + "\\nwindow.__qaClient = queryClient;";
  }
}]`);
inject('    if (route.focusKind === "unsupported") {', `
    const inspect = () => page.evaluate(() => {
      const privateRows = window.__qaClient.getQueryCache().getAll().filter(q =>
        /Vincent QA|device-qa-0001|3SM QA Team/.test(JSON.stringify(q.state.data)));
      return { cached: privateRows.map(q => q.queryKey[0]),
        inDom: /Vincent QA|3SM QA Team/.test(document.body.textContent),
        band: !!document.querySelector("[data-pitwall-decision-band]") };
    });
    const before = await inspect();
    if (route.id === "endurance" && args.has("member")) {
      if (!teamRequests.length || teamRequests.some(id => id !== TEAM_ID) ||
          await page.getByText("QA Tweede team").count()) throw Error("Unexpected team scope");
    }
    await page.evaluate(async () => {
      const {supabase} = await import("/src/integrations/supabase/client.ts");
      const {error} = await supabase.auth.signOut({scope:"local"});
      if (error) throw error;
    });
    await page.waitForTimeout(1400);
    const after = await inspect();
    cell.access = {before, after};
    console.log(JSON.stringify(cell.access));
    cell.ok = before.band && before.inDom && before.cached.length > 0 && !after.inDom && !after.band && after.cached.length === 0;
    return cell;
    if (route.focusKind === "unsupported") {`);
try {
  await writeFile(file, harness, { flag: "wx" });
  const { main } = await import(file.href);
  await main();
} finally { await unlink(file); }
