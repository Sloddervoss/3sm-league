import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PitwallTab } from "@/features/endurance/pitwall/PitwallTab";
import type { EnduranceEvent } from "@/features/endurance/core/types";
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), learning: vi.fn(), pitLoss: vi.fn(), setPooling: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "owner" }, isSuperAdmin: true }) }));
vi.mock("@/features/endurance/core/ActorContext", () => ({ useEnduranceActor: () => ({ actorId: "owner", displayName: (id: string) => id }) }));
vi.mock("@/integrations/supabase/client", () => ({supabase:{
 async rpc(name:string, args:{p_event_id:string;p_team_id:string}) {
  if(name==="pitwall_pooling_state") return {data:{source:"policy",poolingEnabled:!mocks.setPooling.mock.calls.length},error:null};
  if(name==="pitwall_set_pooling") return {data:mocks.setPooling(args),error:null};
  if(name==="pitwall_pit_loss_learned_v2") return {data:await mocks.pitLoss(args),error:null};
  if(name==="get_pitwall_teams") return {data:[{id:"team",name:"Team"}],error:null};
  if(name==="get_pitwall_data") return {data:await mocks.fetch(args.p_event_id,args.p_team_id),error:null};
  if(name==="pitwall_fuel_learning_for_team_v1") return {data:await mocks.learning(args.p_event_id,args.p_team_id),error:null};
  return {data:null,error:null};
 }
}}));
function band(){return document.querySelector('[data-pitwall-decision-band]');}
function panel(){return document.querySelector('[data-pitwall-slot="fuel"]');}
function expectNoCall() {
 expect(band()).toBeNull();
 expect(document.querySelector('[data-pitwall-call]')).toBeNull();
 expect(document.body).not.toHaveTextContent(/GEEN ADVIES|PIT OVER|PIT DEZE RONDE|BLIJF BUITEN/);
}
async function expectOfflineFrame() {
 await waitFor(()=>expect(panel()).toBeVisible());
 expect(mocks.fetch).toHaveBeenCalledWith("race","team");
 expect(document.querySelector('[data-pitwall-connection="offline"]')).toBeVisible();
 expectNoCall();
}
let client: QueryClient;
function response() {
 const now=Date.now();
 return { team:{id:"team",name:"Team"}, telemetry:{received_at:new Date(now).toISOString()},strategy:{},timeline:[],planned_stints:[],
  v3_normalized:{capturedAt:new Date(now).toISOString(),transportSessionId:"simhub-current",identity:{currentDriverId:"12345",carId:"1321",trackId:42,trackConfig:"Endurance"},fuel:{fuelLitres:50,fuelPerLapLitres:3,fuelCapacityLitres:100},timing:{completedLaps:5},session:{sessionTimeRemainingSeconds:3600}} };
}
function envelope() {const now=Date.now(); return {knownModelVersions:["fuel-known-v1"],scope:{driver:"12345",car:"1321",track:42,layout:"Endurance"},transportSessionId:"simhub-current",contribution:{schemaVersion:1,target:"fuel",state:"active",unit:"L/lap",corner:null,modelVersion:"fuel-known-v1",featureVersion:"previous-complete-lap-v1",policyVersion:"personal-fuel-v1",trainedThrough:new Date(now-60000).toISOString(),sourceObservedAt:new Date(now-1000).toISOString(),sourceFrameSequence:null,estimate:3.2,lower:3.1,upper:3.3,independentSessions:20,independentSets:null,contextMatch:true,decisive:true,reasonCodes:[]}};}
function mount(plannedLaps?:number) {client=new QueryClient({defaultOptions:{queries:{retry:false}}});return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/endurance/races/race"]}><PitwallTab event={{id:"race",name:"Race",plannedLaps} as EnduranceEvent}/></MemoryRouter></QueryClientProvider>);}
afterEach(()=>{cleanup();client?.clear();});
beforeEach(()=>{mocks.fetch.mockReset().mockImplementation(async()=>response());mocks.learning.mockReset().mockResolvedValue(null);});
describe("normal endurance pitwall learning chain",()=>{
 it.each([undefined,null,"other"])("geen metingen maar wel eigen deelvoorkeur bij eigenaar %s",async owner=>{
  mocks.pitLoss.mockReset();
  mocks.setPooling.mockReset().mockReturnValue({ok:true,poolingEnabled:false});
  const r=response();
  mocks.fetch.mockResolvedValue({...r,telemetry:{...r.telemetry,...(owner===undefined?{}:{owner_user_id:owner})},
   v3_normalized:{...r.v3_normalized,session:{...r.v3_normalized.session,sessionType:"Race",isInCar:true,observedSessionId:"sim-event12-s0"}}});
  mount();
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
  expect(mocks.pitLoss).not.toHaveBeenCalled();
  const toggle=await screen.findByRole("button",{name:/Mijn pitstops delen · aan/});
  fireEvent.click(toggle);
  await waitFor(()=>expect(toggle).toHaveAttribute("aria-pressed","false"));
  expect(mocks.setPooling).toHaveBeenCalledWith({p_enabled:false});
  expect(mocks.pitLoss).not.toHaveBeenCalled();
 });
 it("toont alleen persoonlijke pitmetingen van een bevestigd eigen raceframe", async () => {
  mocks.pitLoss.mockReset().mockResolvedValue({source:"insufficient",samples:1,lastLaneSeconds:49,lastStandingSeconds:12,lossSeconds:29});
  let observedSessionId="sim-event12-s0";
  let isInCar=true;
  mocks.fetch.mockImplementation(async()=>{
    const r=response();
    return {...r, telemetry:{...r.telemetry,owner_user_id:"owner"}, v3_normalized:{...r.v3_normalized,session:{...r.v3_normalized.session,sessionType:"Race",isInCar,observedSessionId}}};
  });
  const view=mount();
  expect(await screen.findByText("49,0 s")).toBeInTheDocument();
  expect(mocks.pitLoss).toHaveBeenCalledWith({p_driver:"12345",p_car:"1321",p_track_id:42});
  expect(view.container.querySelector("[data-personal-pit-loss]")).toHaveTextContent(/^Pitstraat49,0 sStilstand12,0 s$/);
  expect(band()).toHaveAttribute("data-fuel-per-lap","3");
  const toggle=screen.getByRole("button",{name:/Mijn pitstops delen/});
  observedSessionId="sim-event12-s1";
  mocks.pitLoss.mockImplementation(()=>new Promise(()=>{}));
  await client.invalidateQueries({queryKey:["pitwall","rpc"]});
  await waitFor(()=>expect(mocks.pitLoss).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("49,0 s")).toBeNull();
  isInCar=false;
  await client.invalidateQueries({queryKey:["pitwall","rpc"]});
  await waitFor(()=>expect(view.container.querySelector("[data-personal-pit-loss]")).toBeNull());
  expect(toggle).toBeVisible();
  expect(mocks.pitLoss).toHaveBeenCalledTimes(2);
 });
 it("carries an authorized contribution from the real data hook into the real strategy and normal component",async()=>{
  mocks.learning.mockImplementation(async()=>envelope());mount();
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3.3"));
  expect(mocks.learning).toHaveBeenCalledWith("race","team");
  expect(panel()).toHaveTextContent("3.300 L/ronde");
  expect(panel()).toHaveTextContent("Persoonlijke bovengrens");
 });
 it.each(["absent","denied","context-mismatch"])("preserves measured baseline when %s",async kind=>{
  if(kind==="denied")mocks.learning.mockRejectedValue(new Error("permission denied"));
  if(kind==="context-mismatch")mocks.learning.mockImplementation(async()=>({...envelope(),transportSessionId:"wrong"}));
  mount();await waitFor(()=>expect(mocks.learning).toHaveBeenCalled());
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
 });
 it("does not block telemetry or baseline while optional learning never responds",async()=>{
  mocks.learning.mockImplementation(()=>new Promise(()=>{}));mount();
  await waitFor(()=>expect(mocks.learning).toHaveBeenCalled());
  expect(band()).toHaveAttribute("data-fuel-per-lap","3");
 });
 it("does not request personal learning with stale telemetry",async()=>{
  mocks.fetch.mockImplementation(async()=>{const r=response();r.v3_normalized.capturedAt=new Date(Date.now()-60000).toISOString();return r;});mount();
  await expectOfflineFrame();
  expect(mocks.learning).not.toHaveBeenCalled();
 });
 it("shows a live sector from the normal RPC and hides it for stale telemetry",async()=>{
  function withClock() {
    const data=response();
    return {...data,v3_normalized:{...data.v3_normalized, sectorProgress:{index:2,count:3,elapsedSeconds:14.7,progressPct:41.3,learned:true}}};
  }
  mocks.fetch.mockImplementation(async()=>withClock());
  const view=mount();
  expect(await screen.findByText("Sector 2/3")).toBeInTheDocument();
  expect(view.container.querySelector('[data-sector-clock="2"]')).toHaveTextContent("14.7 s");
  const action = await screen.findByText(/^PIT OVER \d+ RONDES$/);
  expect(action).toBeVisible();
  expect(band()).toContainElement(action);
  mocks.fetch.mockImplementation(async()=>{const old=new Date(Date.now()-60000).toISOString();
  return {...withClock(), telemetry:{received_at:old}, v3_normalized:{...withClock().v3_normalized, capturedAt:old}};});
  await client.invalidateQueries({queryKey:["pitwall","rpc"]});
  // Older deliveries cannot displace an accepted measurement.
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Sector 2/3")).toBeInTheDocument();
  expect(action).toBeVisible();
  cleanup();client.clear();
  mount();
  await expectOfflineFrame();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("Sector 2/3")).not.toBeInTheDocument();
 });
 it("isolates comparisons, repeated deliveries and driver handoff across both real panels",async()=>{
  let driver="12345";
  let rate=3;
  let historic=2.9;
  const start=Date.now()-500000;
  mocks.fetch.mockImplementation(async()=>{
    const r=response();r.v3_normalized.identity.currentDriverId=driver;
    r.v3_normalized.fuel.fuelPerLapLitres=rate;
    const sample=(lap:number,used:number)=>({lap,used,lap_time:90,captured_at:new Date(start+lap*90000).toISOString()});
    return {...r, fuel_samples:[sample(4,9.9),sample(3,historic),sample(3,historic),sample(2,historic),sample(1,historic)]};
  });
  mocks.learning.mockImplementation(async()=>envelope());mount();
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3.3"));
  const refresh=()=>client.invalidateQueries({queryKey:["pitwall","rpc"]});
  await refresh();expect(panel()).toHaveTextContent("3.300 L/ronde");
  expect(panel()).not.toHaveTextContent("9.90");
  expect(panel()).toHaveTextContent("Teamhistorie · alleen vergelijking: 3 rondes · 2.900 L/ronde");
  expect(panel()).toHaveTextContent("fuel-known-v1");
  historic=2.7;await refresh();
  await waitFor(()=>expect(panel()).toHaveTextContent("3 rondes · 2.700 L/ronde"));
  expect(band()).toHaveAttribute("data-fuel-per-lap","3.3");
  expect(panel()).toHaveTextContent("3.300 L/ronde");
  driver="23456";await refresh();
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-source","connector"));
  expect(panel()).toHaveTextContent("3.000 L/ronde");
  expect(panel()).not.toHaveTextContent("fuel-known-v1");
  expect(panel()).toHaveTextContent("0 eigen rondes · spreiding onbekend");
  rate=3.6;await refresh();
  await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3.6"));
  expect(panel()).toHaveTextContent("3.600 L/ronde");
 });
 it("never turns unscoped history or a zero remaining counter into a finish decision",async()=>{
  mocks.fetch.mockImplementation(async()=>({...response(),strategy:{last_completed_laps:5,session_laps_remaining:0},
    fuel_samples:[{lap:1,used:9.9},{lap:2,used:9.9},{lap:3,used:9.9}]}));
  mount();await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
  expect(panel()).not.toHaveTextContent("9.90");
  expect(panel()).toHaveTextContent("Voorlopige schatting");
 });
});
describe("finish through the team reader, strategy hook and both panels",()=>{
 it.each([null,0])("does not subtract the leader gap twice when V3 remaining is %s",async remaining=>{
  mocks.fetch.mockImplementation(async()=>{
   const r=response(),v=r.v3_normalized;
   return {...r,strategy:{session_laps_remaining:7,last_completed_laps:100,updated_at:v.capturedAt},
    v3_normalized:{...v,session:{sessionLapsRemaining:remaining},timing:{completedLaps:100},
    fuel:{...v.fuel,fuelLitres:15},opponents:[{position:1,lap:113,connected:true}]}};
  });
  mount();await waitFor(()=>expect(band()).toHaveTextContent(/PIT OVER/));
  expect(panel()).toHaveTextContent(/Tot finish excl. reserve21[.,]0L/);
 });
 it("uses representative completed laps instead of a slow in-lap",async()=>{
  mocks.fetch.mockImplementation(async()=>{
   const r=response(),v=r.v3_normalized;
   const timeline=[89,90,91,363].map((n,i)=>({event_type:"lap_completed",completed_laps:i+2,
     lap_time_from_deltas_s:n,in_pit_lane:i===3,captured_at:new Date(Date.now()-(3-i)*90000).toISOString()}));
   return {...r,timeline:[...timeline,...Array(5).fill(timeline[3])],
    v3_normalized:{...v,timing:{completedLaps:5,lastLapTimeSeconds:363}}};
  });
  mount();await waitFor(()=>expect(band()).toHaveTextContent(/PIT OVER/));
  expect(panel()).toHaveTextContent(/Tot finish excl. reserve120[.,]0L/);
 });
});
it("never reuses an excluded in-lap when no representative lap remains",async()=>{
 mocks.fetch.mockImplementation(async()=>{
  const r=response(),v=r.v3_normalized;
  return {...r,timeline:[{event_type:"lap_completed",completed_laps:5,in_pit_lane:true,lap_time_from_deltas_s:363}],
   v3_normalized:{...v,timing:{completedLaps:5,lastLapTimeSeconds:363}}};
 });
 mount();await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
 expect(band()).not.toHaveTextContent("BLIJF BUITEN");
 expect(panel()).not.toHaveTextContent("Tot finish excl. reserve");
});
it.each([0,null])("respects a completed event limit with remaining=%s",async remaining=>{
 let completedLaps=39;
 mocks.fetch.mockImplementation(async()=>{const r=response();return {...r,v3_normalized:{...r.v3_normalized,
   timing:{completedLaps},session:{sessionLapsRemaining:remaining}}};});
 mount(40);
 expect(await screen.findByText('BLIJF BUITEN')).toBeVisible();
 const lap=screen.getByText('Ronde · plan 40').nextElementSibling;
 expect(lap).toHaveTextContent(/^39$/);
 completedLaps=40;
 await client.invalidateQueries({queryKey:["pitwall","rpc"]});
 await waitFor(()=>expect(lap).toHaveTextContent(/^40$/));
 expect(lap).toBeVisible();
 expect(panel()).toBeVisible();
 expectNoCall();
});
it.each([6,0,null])("rejects an unusable lap event %s instead of using a slow last lap",async lap=>{
 mocks.fetch.mockImplementation(async()=>{const r=response();return {...r,timeline:[{event_type:"lap_completed",completed_laps:lap,lap_time_from_deltas_s:90}],
   v3_normalized:{...r.v3_normalized,timing:{completedLaps:5,lastLapTimeSeconds:363}}};});
 mount();await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
 expect(band()).not.toHaveTextContent("BLIJF BUITEN");
 expect(panel()).not.toHaveTextContent("Tot finish excl. reserve");
});
it("cannot clear a timed team finish on a majority of slow laps",async()=>{
 mocks.fetch.mockImplementation(async()=>{const r=response();return {...r,timeline:[89,363,364].map((seconds,i)=>({event_type:"lap_completed",completed_laps:i+2,lap_time_from_deltas_s:seconds})),
   v3_normalized:{...r.v3_normalized,timing:{completedLaps:4,lastLapTimeSeconds:364}}};});
 mount();await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
 expect(band()).not.toHaveTextContent("BLIJF BUITEN");
 expect(panel()).not.toHaveTextContent("Tot finish excl. reserve");
});
it("withholds a timed finish for two similar laps without a session reference",async()=>{
 mocks.fetch.mockImplementation(async()=>{const r=response();return {...r,timeline:[363,364].map((seconds,i)=>({event_type:"lap_completed",completed_laps:i+3,lap_time_from_deltas_s:seconds})),
   v3_normalized:{...r.v3_normalized,timing:{completedLaps:4,lastLapTimeSeconds:364}}};});
 mount();await waitFor(()=>expect(band()).toHaveAttribute("data-fuel-per-lap","3"));
 expect(band()).not.toHaveTextContent("BLIJF BUITEN");
 expect(panel()).not.toHaveTextContent("Tot finish excl. reserve");
});
it("withholds the last-lap finish claim in both panels without a session reference",async()=>{
 mocks.fetch.mockImplementation(async()=>{const r=response();return {...r,timeline:[363,364,365].map((seconds,i)=>({event_type:"lap_completed",completed_laps:i+2,lap_time_from_deltas_s:seconds})),
   v3_normalized:{...r.v3_normalized,session:{sessionTimeRemainingSeconds:0},timing:{completedLaps:4,lastLapTimeSeconds:365}}};});
 mount();
 await waitFor(()=>expect(document.querySelector('[data-pitwall-kpi]')).toHaveTextContent('6:05.000'));
 expectNoCall();
 expect(panel()).not.toHaveTextContent("Tot finish excl. reserve");
});
it.each(["inactive_run", "unlinked_telemetry"])("keeps sector timing, not a race recommendation, in %s", async status => {
  mocks.pitLoss.mockClear();
  mocks.fetch.mockImplementation(async () => {
    const data = response();
    return { ...data, context: { status, view: "none" }, v3_normalized: { ...data.v3_normalized,
      identity: { ...data.v3_normalized.identity, trackName: "Spa" },
      sectorProgress: { index: 2, count: 3, elapsedSeconds: 14.7, progressPct: 41.3, learned: true } } };
  });
  const view = mount();
  expect(await screen.findByText("Sector 2/3")).toBeInTheDocument();
  expect(view.container.querySelector("[data-pitwall-decision-band]")).toBeNull();
  expect(view.container).not.toHaveTextContent(/Andere bron|PIT OVER|BLIJF BUITEN|Geen pitwall-data/);
  expect(mocks.pitLoss).not.toHaveBeenCalled();
  expect(mocks.learning).not.toHaveBeenCalled();
});
