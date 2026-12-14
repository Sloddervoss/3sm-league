import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = process.cwd();
const repositoryRoot = join(root, "src/features/endurance/repository");
const walk = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});
const repositoryFiles = walk(repositoryRoot).filter((path) => /\.ts$/.test(path) && !/\.(test|spec)\.ts$/.test(path));

// These are explicit capabilities, not a blanket endurance_* RPC permission.
const allowedRpcs = new Set([
  "endurance_replace_draft_stints", "endurance_apply_stint_updates", "endurance_race_control_apply",
  "endurance_list_race_control_audit", "endurance_activate_iracing_slot", "endurance_iracing_interest_summary",
  "endurance_set_iracing_interest", "endurance_iracing_slot_interest_summary", "endurance_set_iracing_slot_interest",
  "endurance_iracing_slot_interest_members", "endurance_iracing_manager_interest_overview", "endurance_current_capabilities",
  "endurance_publish_plan", "endurance_team_workspace", "endurance_manage_team", "endurance_apply_team_proposal",
  "endurance_sync_practice_pace", "get_pitwall_data", "get_pitwall_teams", "get_endurance_archive_summary",
  "endurance_learning_summary",
  // 0242d927 + c9dd7da7; authenticated contracts in the round-interest / season-batch migrations.
  "endurance_round_interest", "endurance_save_round_interest", "endurance_covered_rounds",
]);
const rpcNames = (source: string): (string | null)[] => {
  const names: (string | null)[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ((ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "rpc")
      || (ts.isElementAccessExpression(node.expression) && ts.isStringLiteral(node.expression.argumentExpression)
        && node.expression.argumentExpression.text === "rpc"))) {
      const name = node.arguments[0];
      names.push(name && ts.isStringLiteral(name) ? name.text : null);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("repository.ts", source, ts.ScriptTarget.Latest, true));
  return names;
};
const unauthorizedRpcs = (source: string) => rpcNames(source).filter((name) => name === null || !allowedRpcs.has(name));

describe("endurance repository data-access contract (Fase 3)", () => {
  it("alle repository-bestanden refereren uitsluitend endurance_*-tabellen", () => {
    for (const file of repositoryFiles) {
      const source = readFileSync(file, "utf8");
      // Alle .from("...") oproepen mogen alleen endurance_*-namen bevatten.
      const fromCalls = [...source.matchAll(/\.from\(\s*"([^"]+)"/g)].map((m) => m[1]);
      for (const table of fromCalls) {
        expect(table.startsWith("endurance_"), `${file} referert "${table}" — alleen endurance_* toegestaan`).toBe(true);
      }
    }
  });

  it("bevat geen RAW SQL, ongeautoriseerde RPC, fetch() of non-endurance client access", () => {
    const combined = repositoryFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    // Atomische Endurance-RPC's blijven binnen dezelfde repositorygrens expliciet toegestaan.
    const rpcCalls = rpcNames(combined);
    expect(rpcCalls).toContain("endurance_activate_iracing_slot");
    for (const rpc of ["endurance_round_interest", "endurance_save_round_interest", "endurance_covered_rounds"]) {
      expect(rpcCalls).toContain(rpc);
    }
    expect(unauthorizedRpcs(combined)).toEqual([]);
    expect(combined).not.toMatch(/\bfetch\s*\(/);
    expect(combined).not.toMatch(/\bXMLHttpRequest\b/);
    expect(combined).not.toMatch(/POSTGREST/);
    // ELKE from-call is een literale endurance_*-string.
    const nonLiteral = [...combined.matchAll(/\.from\(\s*[^"`]/g)];
    expect(nonLiteral).toHaveLength(0);
  });

  it("alle vier repositories gebruiken een expliciete endurance_-tabel", () => {
    const combined = repositoryFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    for (const table of [
      "endurance_events", "endurance_registrations", "endurance_teams",
      "endurance_team_members", "endurance_stints",
    ]) {
      expect(combined).toContain(`"${table}"`);
    }
  });

  it("allows documented RPCs but rejects unknown and dynamic capabilities", () => {
    for (const rpc of allowedRpcs) expect(unauthorizedRpcs(`client.rpc('${rpc}')`)).toEqual([]);
    expect(rpcNames('// client.rpc("unapproved")')).toEqual([]);
    for (const call of ['client.rpc("admin_get_all_profiles")', 'client.rpc("endurance_unapproved")',
      'client.rpc(name)', 'client.rpc(`endurance_${action}`)', 'client["rpc"]("unapproved")', "client['rpc']('unapproved')"]) {
      expect(unauthorizedRpcs(call), call).toHaveLength(1);
    }
  });
});
