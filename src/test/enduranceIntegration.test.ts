import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const enduranceRoot = "src/features/endurance";
const walk = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const allEnduranceFiles = walk(enduranceRoot).filter((path) => /\.[jt]sx?$/.test(path) && !/\.(test|spec)\.[jt]sx?$/.test(path));
const enduranceSource = allEnduranceFiles.map((path) => readFileSync(path, "utf8")).join("\n");

// Repository and relay are data adapters. Later additions are allowed only at
// their exact call sites, not by excluding calendar/ or pitwall/ wholesale.
const relayFile = "src/features/endurance/race-control/SimHubTelemetryPanel.tsx";
const dataAccessRoot = "src/features/endurance/repository";
const clientImport = 'import { supabase } from "@/integrations/supabase/client";';
const adapterCalls: Record<string, string[]> = {
  // ed1d82b8: static, same-origin, read-only schedule preview.
  [`${enduranceRoot}/calendar/preliminaryEndurance.ts`]: [
    'fetch("/downloads/iracing-endurance-preview.json", { cache: "no-cache" })',
  ],
  // e07b59d5 and bb4545ed: learned loss and the member's sharing preference.
  [`${enduranceRoot}/pitwall/useLearnedPitLoss.ts`]: [clientImport, "loadLearnedPitLoss(supabase, scope)"],
  [`${enduranceRoot}/pitwall/usePoolingPreference.ts`]: [
    clientImport, 'supabase.rpc("pitwall_pooling_state")',
    'supabase.rpc("pitwall_set_pooling", { p_enabled: enabled })',
  ],
};
const coreFiles = allEnduranceFiles.filter((path) => path.replace(/\\/g, "/") !== relayFile
  && !path.replace(/\\/g, "/").startsWith(`${dataAccessRoot}/`));
const assertPlanningIsolation = (path: string, source: string) => {
  for (const call of adapterCalls[path.replace(/\\/g, "/")] ?? []) {
    expect(source, `${path}: missing documented adapter call`).toContain(call);
    source = source.replace(call, ""); // Remove exactly one occurrence; duplicates remain forbidden.
  }
  expect(source, path).not.toMatch(/\bfetch\s*\(/);
  for (const forbidden of ["@/integrations/supabase", "@supabase/supabase-js", "supabase.from(", "supabase.functions", "supabase.channel", "XMLHttpRequest", "new WebSocket", "sendBeacon("]) {
    expect(source, path).not.toContain(forbidden);
  }
  expect(source, path).not.toMatch(/\bsupabase\s*(?:\.|\[)/);
};

describe("endurance integration and isolation (super-admin-only canary)", () => {
  it("is a super-admin-only project: gate op route, menu en footer", () => {
    const page = readFileSync("src/features/endurance/shell/EndurancePage.tsx", "utf8");
    const navbar = readFileSync("src/components/Navbar.tsx", "utf8");
    const footer = readFileSync("src/components/Footer.tsx", "utf8");
    const app = readFileSync("src/App.tsx", "utf8");
    // Route-guard: alleen super-admin renders de content; anders redirect/weigering.
    expect(page).toContain("isSuperAdmin");
    expect(page).toContain('Navigate to="/auth?redirect=/endurance"');
    // Menu/footer-link uitsluitend voor super-admin, niet op een DEV-vlag.
    expect(navbar).toContain("isSuperAdmin");
    expect(navbar).toContain("Endurance");
    expect(footer).toContain("isSuperAdmin");
    expect(app).toContain('path="/endurance/*"');
    // Geen dev-only vlag meer als toegangsmechanisme voor livegang.
    expect(enduranceSource).not.toContain("localEnduranceMvp");
    expect(navbar).not.toMatch(/VITE_ENDURANCE_LOCAL_MVP/);
    expect(footer).not.toMatch(/VITE_ENDURANCE_LOCAL_MVP/);
  });

  it("keeps the planning core free of data-platform escape hatches", () => {
    expect(coreFiles).toContain(`${enduranceRoot}/core/actions.ts`);
    for (const path of coreFiles) assertPlanningIsolation(path, readFileSync(path, "utf8"));
  });

  it("rejects escape hatches in core and in every narrowly allowed adapter", () => {
    const paths = [`${enduranceRoot}/core/actions.ts`, ...Object.keys(adapterCalls)];
    for (const path of paths) {
      const source = readFileSync(path, "utf8");
      assertPlanningIsolation(path, source);
      for (const escape of ['fetch("https://example.invalid")', 'supabase.from("profiles")',
        'supabase.rpc("unapproved")', "new XMLHttpRequest()", 'new WebSocket("wss://example.invalid")',
        'navigator.sendBeacon("/leak")', 'import { createClient } from "@supabase/supabase-js";']) {
        expect(() => assertPlanningIsolation(path, `${source}\n${escape}`), `${path}: ${escape}`).toThrow();
      }
    }
    const feedPath = `${enduranceRoot}/calendar/preliminaryEndurance.ts`;
    const feed = readFileSync(feedPath, "utf8");
    expect(() => assertPlanningIsolation(feedPath, feed.replace("no-cache", "force-cache"))).toThrow();
    expect(() => assertPlanningIsolation(`${enduranceRoot}/core/injected.ts`, feed)).toThrow();
  });

  it("scopes the central SimHub relay to the telemetry panel only", () => {
    const relay = readFileSync(relayFile, "utf8");
    expect(relay).toContain('listCentralSimHubDevices');
    expect(relay).toContain('readCentralSimHubTelemetry');
    // Intrekken/pairing blijft op de gecentraliseerde pairingpagina (super-admin canary),
    // niet op het Race-Control-pad.
    expect(relay).not.toContain("revokeCentralSimHubDevice");
  });

  it("contains mobile-safe overflow and stacked layout contracts", () => {
    expect(enduranceSource).toContain("overflow-x-auto");
    expect(enduranceSource).toContain("min-w-[720px]");
    expect(enduranceSource).toContain("sm:grid-cols");
    expect(enduranceSource).toContain("data-no-translate");
  });
});
