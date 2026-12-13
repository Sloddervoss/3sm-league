import {expect, it} from "vitest";
import {freezeFuelReplay,scoreFuelReplay,reportFuelReplay} from "./fuelReplay";
import type {VisibleFuelRevision} from "./fuelEvidence";

// Synthetic independent controls; not production accuracy claims.
const owner="a0000000-0000-4000-8000-000000000001";
const device="d0000000-0000-4000-8000-000000000001";
const id="f0000000-0000-4000-8000-000000000001";
const t=Date.parse("2026-01-01T00:00:00Z");
function lap(n:number,used=3,driver="12345",flags={},session=10):VisibleFuelRevision {
 const end=t+n*90000;
 return {id:`e0000000-0000-4000-8000-${String(n).padStart(12,"0")}`,owner,device,
  policyVersion:1,knownAt:end+100,collectionStartedAt:t-1000,allowed:true,superseded:false,
  payload:{lap_number:n,complete:true,started_at:new Date(end-90000).toISOString(),ended_at:new Date(end).toISOString(),
   fuel_start_litres:60-3*(n-1),fuel_end_litres:60-3*(n-1)-used,
   observation:{version:2,capture:{deviceId:device},interval:{samples:900,maxGapSeconds:0.1,unknownSeconds:0,edgeBeforeSeconds:0,edgeAfterSeconds:0},
    context:{carId:"car",trackId:42,trackConfig:"full",sessionUniqueId:session,sessionNumber:0},
    fuelQuality:{driverId:driver,driverChanged:false,resetOrTow:false,pitRoad:false,refuel:false,...flags}}}};
}
const rows=()=>[lap(1),lap(2),lap(3),lap(4)];
const freeze=(r:VisibleFuelRevision[],at=t+360500)=>freezeFuelReplay(r,{id,asOf:at,baseline:2.8,baselineVersion:"c170943e",sourceLap:4});
it("locks N+2 before the target, pairs one measurement, reports refused coverage",()=>{
 const inputs=rows();const issued=freeze(inputs)!;
 expect(issued.forecast.targetLap).toBe(6);
 expect(issued.candidate).toBe(3);
 inputs[0].payload.fuel_end_litres=0;
 expect(Object.isFrozen(issued.forecast.baselineSamples)).toBe(true);
 expect(scoreFuelReplay(issued,lap(5))).toBeNull();
 expect(scoreFuelReplay(issued,lap(6,3,"other"))).toBeNull();
 expect(scoreFuelReplay(issued,lap(6,3,"12345",{},11))).toBeNull();
 expect(scoreFuelReplay(freeze(rows(),t+450000)!,lap(6))).toBeNull();
 const result=scoreFuelReplay(issued,lap(6))!;
 expect(reportFuelReplay([result,result]).paired).toBe(0);
 expect(()=>reportFuelReplay([result,{...result,session:"other",id:"new",revision:"different"}])).toThrow("Split replay");
 expect(result.candidateError).toBe(0);
 expect(result.baselineError).toBeCloseTo(0.2);
 expect(reportFuelReplay([result,null])).toMatchObject({attempts:2,paired:1,refused:1,coverage:0.5,candidateUnder:0,baselineUnder:1});
 expect(reportFuelReplay([null]).candidateMae).toBeNull();
});
it("drops future revisions before conflicts and never joins sessions or duplicate laps",()=>{
 const future={...lap(3,8),knownAt:t+400000};
 expect(freeze([...rows(),future])).toEqual(freeze(rows()));
 expect(freeze([...rows(),lap(3)])?.revisions).toHaveLength(4);
 expect(freeze([...rows(),lap(3,8)])).toBeNull();
 expect(freeze([lap(1),lap(2),lap(3,3,"other"),lap(4)])).toBeNull();
 expect(freeze([lap(1),lap(2),lap(3,3,"12345",{},7),lap(4)])).toBeNull();
 expect(freeze([lap(1),lap(2),lap(4)])).toBeNull();
});
it.each([{pitRoad:true},{refuel:true},{driverChanged:true},{resetOrTow:true},{resetOrTow:null}])("refuses unproven intervals %j",flags=>{
 expect(freeze([lap(1),lap(2),lap(3),lap(4,9.9,"12345",flags)])).toBeNull();
});
it("rejects gaps and an incomplete lap even with plausible fuel",()=>{
 const half=lap(4);half.payload.started_at=new Date(t+315000).toISOString();
 expect(freeze([...rows().slice(0,3),half])).toBeNull();
 expect(freeze([lap(1),lap(2),lap(3),lap(4,.3)])).toBeNull();
});
