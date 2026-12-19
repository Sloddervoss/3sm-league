import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const roleValues = readFileSync("supabase/migrations/20260806100000_endurance_alpha_role_values.sql", "utf8");
const roleHelpers = readFileSync("supabase/migrations/20260806101000_endurance_alpha_role_helpers.sql", "utf8");
const pairing = readFileSync("supabase/migrations/20260806104000_endurance_role_pairing.sql", "utf8");
const ingest = readFileSync("supabase/migrations/20260806110000_endurance_ingest_staff.sql", "utf8");
const rls = readFileSync("supabase/migrations/20260806112000_endurance_rls_roles.sql", "utf8");
const participantAccess = readFileSync("supabase/migrations/20260809150000_endurance_participant_access.sql", "utf8");
const auth = readFileSync("src/contexts/AuthContext.tsx", "utf8");
const page = readFileSync("src/features/endurance/shell/EndurancePage.tsx", "utf8");
const navbar = readFileSync("src/components/Navbar.tsx", "utf8");
const vehiclePanel = readFileSync("src/features/endurance/workspace/VehicleVotePanel.tsx", "utf8");
const actorContext = readFileSync("src/features/endurance/core/EnduranceActorProvider.tsx", "utf8");
const sharedQueries = readFileSync("src/hooks/data/useSharedQueries.ts", "utf8");
const stintPlanner = readFileSync("src/features/endurance/stints/StintPlanner.tsx", "utf8");

describe("endurance alpha-rollen (tester + endurance_manager)", () => {
  it("voegt beide rollen toe vóór de helperfuncties ze gebruiken", () => {
    expect(roleValues).toContain("'tester'");
    expect(roleValues).toContain("'endurance_manager'");
    expect(roleValues).not.toContain("CREATE OR REPLACE FUNCTION");
    expect(roleHelpers).toContain("CREATE OR REPLACE FUNCTION public.is_endurance_manager");
    expect(roleHelpers).toContain("CREATE OR REPLACE FUNCTION public.is_endurance_staff");
  });

  it("laat endurance-ster hun eigen device koppelen via de pairing-RPC", () => {
    expect(pairing).toContain("simhub_create_device_pairing_code");
    expect(pairing).toContain("simhub_exchange_pairing_code");
    expect(pairing).toContain("is_endurance_staff");
  });

  it("verruimt de ingest owner-check naar endurance-ster zodat testers kunnen streamen", () => {
    expect(ingest).toContain("public.is_endurance_staff(v_device.owner_user_id)");
  });

  it("vervangt brede tester-reads door discovery en participant-RLS", () => {
    expect(rls).toContain('"endurance manager all"');
    expect(participantAccess).toContain('DROP POLICY IF EXISTS "endurance staff view"');
    expect(participantAccess).toContain("endurance_can_discover_event");
    expect(participantAccess).toContain("endurance_is_participant");
    expect(participantAccess).toContain('"endurance own registration select"');
    expect(participantAccess).toContain('"endurance own notifications select"');
  });

  it("exposeert de rollen in AuthContext en past ze toe in gates", () => {
    // Met de open beta is tester functioneel uit de frontend verdwenen. De rol
    // bestaat nog in de database (bestaande toekenningen blijven), maar
    // AuthContext geeft er geen vlag meer voor en niets stuurt er nog op.
    expect(auth).not.toContain("isTester");
    expect(auth).not.toContain('roles.has("tester")');
    expect(auth).toContain("isEnduranceManager");
    expect(auth).toContain('roles.has("endurance_manager")');
    expect(page).toContain("useEnduranceCapabilities(user?.id");
    expect(page).toContain("capabilities.can_access");
    expect(navbar).toContain("enduranceCapabilities.can_access");
    // De wachtstand mag niet meer overgeslagen worden door staff: voorheen
    // zagen zij op basis van de fallback al toegang vóór de server antwoordde.
    expect(page).not.toContain("legacyStaff");
  });

  it("maakt tester niet meer toekenbaar in het rolbeheer", () => {
    const rolesModule = readFileSync("src/features/control-room/roles/RolesRightsModule.tsx", "utf8");
    expect(rolesModule).toContain('type ManagedRole = "admin" | "moderator" | "editor" | "endurance_manager";');
    expect(rolesModule).not.toContain('{ id: "tester"');
  });

  it("valt bij een kapotte capabilities-RPC niet terug op tester-toegang", () => {
    const capabilities = readFileSync("src/features/endurance/repository/capabilitiesRepository.ts", "utf8");
    // De noodfallback mag nooit ruimer zijn dan wat de server toestaat: geen
    // tester, en gewone leden krijgen niets tot de server antwoordt.
    expect(capabilities).not.toContain("isTester");
    expect(capabilities).toContain("staffFallbackCapabilities");
    expect(capabilities).toContain("usingFallback");
  });

  it("staat endurance-managers toe de definitieve auto te bevestigen (niet alleen super-admin)", () => {
    expect(vehiclePanel).toContain("isSuperAdmin, isEnduranceManager");
    expect(vehiclePanel).toContain("isSuperAdmin || isEnduranceManager");
  });

  it("lost drivernamen op via echte profielen i.p.v. kale id-nummers", () => {
    // ActorContext mag nooit terugvallen op een kale uuid: hij toont echte
    // profielnamen (iRacing-naam primair, profielnaam fallback) aangeleverd via
    // de names-map. De lookup zelf woont in de repository-laag (core blijft
    // datapatform-onschuldig).
    expect(actorContext).toContain("names.get(id)");
    expect(actorContext).toContain("ENDURANCE_TEST_ACTORS.find");
    // public_profiles wordt in de gedeelde site-hook gelezen (iRacing-naam primair).
    expect(sharedQueries).toContain("useDriverNameMap");
    expect(sharedQueries).toContain('.from("public_profiles")');
    expect(sharedQueries).toContain("iracing_name");
    // En de shell levert die map aan de provider door.
    const page2 = readFileSync("src/features/endurance/shell/EndurancePage.tsx", "utf8");
    expect(page2).toContain("useDriverNameMap()");
    expect(page2).toContain("names={profileNames}");
  });

  it("geeft echte drivernamen door aan de stint-tijdlijn i.p.v. een lege persone-lijst", () => {
    // StintPlanner bouwde de tijdlijn ooit met personas={[]}, waardoor elke stint
    // als driver-id-nummer viel op de kale user-id. Nu levert hij personae op
    // basis van de teamleden en displayName (profielnaam). De tijdlijn zelf toont
    // driver?.name ?? driverId en mag nooit leeg gelaten worden.
    expect(stintPlanner).toContain("const personas = useMemo(");
    expect(stintPlanner).toContain("name: displayName(m.user_id)");
    expect(stintPlanner).toContain("personas={personas}");
    expect(stintPlanner).not.toContain("personas={[]}");
  });
});
