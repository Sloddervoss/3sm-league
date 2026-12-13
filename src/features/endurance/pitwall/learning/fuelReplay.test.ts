import {expect, it} from "vitest";
import {freezeFuelReplay,scoreFuelReplay,reportFuelReplay,OLD_ENGINE_VERSION,REPLAY_CANDIDATE_VERSION} from "./fuelReplay";
import type {FuelReplayCase,FuelReplayAttempt,RefusedFuelReplay} from "./fuelReplay";
import type {VisibleFuelRevision} from "./fuelEvidence";

// Synthetic independent controls; not production accuracy claims and no real data.
const ownerA="a0000000-0000-4000-8000-000000000001";
const deviceA="d0000000-0000-4000-8000-000000000001";
const ownerB="a0000000-0000-4000-8000-000000000002";
const deviceB="d0000000-0000-4000-8000-000000000002";
const forecastId="f0000000-0000-4000-8000-000000000001";
const t=Date.parse("2026-01-01T00:00:00Z");
const contextOf=(owner:string,device:string,driver:string)=>JSON.stringify([owner,device,driver,"car",42,"full"]);
const sessionOf=(session:number)=>JSON.stringify([session,0]);
const revId=(tag:number)=>`e0000000-0000-4000-8000-${String(tag).padStart(12,"0")}`;

interface LapOptions {
  used?: number; driver?: string; session?: number; owner?: string; device?: string;
  tag?: number; knownAt?: number; startAt?: number; endAt?: number; superseded?: boolean;
  complete?: boolean; flags?: Record<string, unknown>;
}
function lap(n:number, o:LapOptions={}):VisibleFuelRevision {
  const used=o.used??3, driver=o.driver??"12345", session=o.session??10;
  const owner=o.owner??ownerA, device=o.device??deviceA;
  const end=o.endAt??t+n*90000, start=o.startAt??end-90000;
  const tag=o.tag??n+(o.driver==="oud"?100:0);
  return {id:revId(tag),owner,device,policyVersion:1,knownAt:o.knownAt??end+100,
    collectionStartedAt:t-1000,allowed:true,superseded:o.superseded??false,
    payload:{lap_number:n,complete:o.complete??true,started_at:new Date(start).toISOString(),
      ended_at:new Date(end).toISOString(),fuel_start_litres:60-3*(n-1),
      fuel_end_litres:60-3*(n-1)-used,
      observation:{version:2,capture:{deviceId:device},
        interval:{samples:900,maxGapSeconds:0.1,unknownSeconds:0,edgeBeforeSeconds:0,edgeAfterSeconds:0},
        context:{carId:"car",trackId:42,trackConfig:"full",sessionUniqueId:session,sessionNumber:0},
        fuelQuality:{driverId:driver,driverChanged:false,resetOrTow:false,pitRoad:false,refuel:false,...o.flags}}}};
}
// A driver handover: prior comes from the archived reader.
const handover=(tagBase=0)=>[
  lap(1,{used:2.6,driver:"oud",tag:tagBase+101}),lap(2,{used:2.6,driver:"oud",tag:tagBase+102}),
  lap(3,{used:2.6,driver:"oud",tag:tagBase+103}),lap(4,{used:2.6,driver:"oud",tag:tagBase+104}),
  lap(5,{used:2.6,driver:"oud",tag:tagBase+105}),
  lap(6),lap(7),lap(8),lap(9),
];
const caseA=(over:Partial<FuelReplayCase>={}):FuelReplayCase=>({id:forecastId,asOf:t+9*90000+500,sourceLap:9,
  owner:ownerA,device:deviceA,policyVersion:1,context:contextOf(ownerA,deviceA,"12345"),
  session:sessionOf(10),frame:{context:contextOf(ownerA,deviceA,"12345"),session:sessionOf(10),sourceLap:9,
    knownAt:t+9*90000+200,race_fuel_per_lap_litres:2.6,fuel_per_lap_litres:2.8,fuelPerLapLitres:3.1},...over});

it("computes the pinned old engine on the same case instead of a caller baseline",()=>{
  const rows=handover();const issued=freezeFuelReplay(rows,caseA());
  expect(issued.status).toBe("issued");
  if(issued.status!=="issued")return;
  expect(issued.forecast.targetLap).toBe(11); // N+2, never N+1
  expect(issued.candidate).toBe(3);
  expect(issued.baseline).toBeCloseTo(2.6, 10);
  expect(issued.baselineVersion).toBe(OLD_ENGINE_VERSION);
  expect(issued.candidateVersion).toBe(REPLAY_CANDIDATE_VERSION);
  expect(issued.baselineInput).toEqual(caseA().frame);
  const f=caseA().frame!;
  for(const frame of [undefined,{...f,knownAt:caseA().asOf+1},{...f,session:"wrong"},{...f,context:"wrong"}]){
    expect(freezeFuelReplay(rows,caseA({frame}))).toMatchObject({status:"refused",reason:"baseline-unavailable"});
  }
  expect(freezeFuelReplay(rows,caseA({frame:{...f,race_fuel_per_lap_litres:null}}))).toMatchObject({baseline:2.8});
  expect(freezeFuelReplay(rows,caseA({frame:{...f,race_fuel_per_lap_litres:null,fuel_per_lap_litres:null}}))).toMatchObject({baseline:3.1});
  const upper=freezeFuelReplay(rows,caseA({frame:{...f,learnedUpper:3.3}}));
  expect(upper.status==="issued"&&upper.baseline).toBe(3.3);
  rows[0].payload.fuel_end_litres=0;
  expect(issued.forecast.baselineSamples).toEqual([3,3,3,3]);
  expect(Object.isFrozen(issued.forecast.baselineSamples)).toBe(true);
  expect(Object.isFrozen(issued.baselineInput)).toBe(true);
});

it("pairs exactly one independent N+2 measurement and refuses every other target",()=>{
  const issued=freezeFuelReplay(handover(),caseA());
  const scored=scoreFuelReplay(issued,lap(11));
  expect(scored).toMatchObject({status:"paired",candidateError:0,id:forecastId});
  expect(scored.status==="paired"&&scored.baselineError).toBeCloseTo(0.4, 10);
  expect(scoreFuelReplay(issued,lap(10))).toMatchObject({status:"refused",reason:"not-pairable"});
  expect(scoreFuelReplay(issued,lap(11,{driver:"other"}))).toMatchObject({status:"refused"});
  expect(scoreFuelReplay(issued,lap(11,{superseded:true}))).toMatchObject({status:"refused",reason:"target-not-qualified"});
  const input=handover()[8];
  expect(scoreFuelReplay(issued,input)).toMatchObject({status:"refused",reason:"target-used-as-input"});
  // The forecast must be frozen strictly before the target lap starts.
  const atStart=freezeFuelReplay(handover(),caseA({asOf:t+10*90000}));
  expect(scoreFuelReplay(atStart,lap(11))).toMatchObject({status:"refused",reason:"not-pairable"});
  const justBefore=freezeFuelReplay(handover(),caseA({asOf:t+10*90000-2}));
  expect(scoreFuelReplay(justBefore,lap(11))).toMatchObject({status:"paired"});
});

it("lets the robust estimator absorb one outlier only while enough samples remain",()=>{
  const withOutlier=[lap(6),lap(7,{used:9.9}),lap(8),lap(9)];
  const issued=freezeFuelReplay(withOutlier,caseA());
  expect(issued.status==="issued"&&issued.candidate).toBe(3);
  const tooFew=[lap(7,{used:9.9}),lap(8),lap(9)];
  expect(freezeFuelReplay(tooFew,caseA())).toMatchObject({status:"refused",reason:"insufficient-series"});
});

it("filters foreign, superseded, future and unproven revisions causally",()=>{
  const base=freezeFuelReplay(handover(),caseA());
  const foreign=lap(8,{used:9,owner:ownerB,device:deviceB,tag:900});
  const superseded=lap(7,{used:8,superseded:true,tag:901});
  const futureLap=lap(10,{used:1,tag:902});
  const futureKnowledge=lap(7,{used:8,tag:903,knownAt:t+9*90000+600});
  const half=lap(8,{tag:904,complete:false});
  expect(freezeFuelReplay([...handover(),foreign,superseded,futureLap,futureKnowledge,half],caseA())).toEqual(base);
});

it("fails closed on a real contradiction or a gap in the measured series",()=>{
  const contradiction=[...handover(),lap(7,{used:3.2,tag:905})];
  expect(freezeFuelReplay(contradiction,caseA())).toMatchObject({status:"refused",reason:"conflicting-revision"});
  const gap=handover().filter(row=>row.payload.lap_number!==8);
  expect(freezeFuelReplay(gap,caseA())).toMatchObject({status:"refused",reason:"gap-in-series"});
  const missingSource=handover().filter(row=>row.payload.lap_number!==9);
  expect(freezeFuelReplay(missingSource,caseA())).toMatchObject({status:"refused",reason:"missing-source-lap"});
  expect(freezeFuelReplay(handover(),caseA({sourceLap:2}))).toMatchObject({status:"refused",reason:"invalid-case"});
  expect(freezeFuelReplay(handover(),caseA({id:"not-a-uuid"}))).toMatchObject({status:"refused",reason:"invalid-case"});
  expect(freezeFuelReplay(handover(),caseA({asOf:NaN}))).toMatchObject({status:"refused",reason:"invalid-case",case:{context:caseA().context,session:caseA().session}});
});

it("reports per combination and session, including refusals, without throwing on mixed streams",()=>{
  const rows=handover();
  const issued=freezeFuelReplay(rows,caseA());
  const gapFreeze=freezeFuelReplay(handover().filter(row=>row.payload.lap_number!==8),caseA());
  expect(gapFreeze.status).toBe("refused");
  if(gapFreeze.status!=="refused")return;
  const attempts:(FuelReplayAttempt|RefusedFuelReplay)[]=[
    scoreFuelReplay(issued,lap(11)),
    scoreFuelReplay(issued,lap(11)), // duplicate delivery must not double-count
    scoreFuelReplay(issued,lap(10)),
    gapFreeze,
  ];
  const teamB=[lap(1,{used:3.5,driver:"beta",owner:ownerB,device:deviceB,session:20,tag:801}),
    lap(2,{used:3.5,driver:"beta",owner:ownerB,device:deviceB,session:20,tag:802}),
    lap(3,{used:3.5,driver:"beta",owner:ownerB,device:deviceB,session:20,tag:803}),
    lap(4,{used:3.5,driver:"beta",owner:ownerB,device:deviceB,session:20,tag:804})];
  const caseB: FuelReplayCase={...caseA(),id:"f0000000-0000-4000-8000-000000000002",
    asOf:t+4*90000+500,sourceLap:4,owner:ownerB,device:deviceB,
    context:contextOf(ownerB,deviceB,"beta"),session:sessionOf(20),frame:{context:contextOf(ownerB,deviceB,"beta"),
      session:sessionOf(20),sourceLap:4,knownAt:t+360200,fuelPerLapLitres:3.5}};
  const caseC={...caseA(),id:"f0000000-0000-4000-8000-000000000003",
    context:contextOf(ownerA,deviceA,"gamma"),session:sessionOf(30)};
  attempts.push(scoreFuelReplay(freezeFuelReplay(teamB,caseB),lap(6,{used:3.5,driver:"beta",owner:ownerB,device:deviceB,session:20,tag:806})));
  const emptyCase=freezeFuelReplay([],caseC);
  expect(emptyCase.status).toBe("refused");
  if(emptyCase.status==="refused")attempts.push(emptyCase);
  const report=reportFuelReplay(attempts);
  if (process.env.PITWALL_REPLAY_REPORT === "1") process.stdout.write("SYNTHETIC_REPORT="+JSON.stringify(report)+"\n");
  expect(report.groups).toHaveLength(3);
  expect(report.groups[0]).toMatchObject({session:sessionOf(10),attempts:4,paired:1,refused:3,coverage:0.25,
    candidateUnder:0,baselineUnder:1,
    refusals:{"duplicate-attempt":1,"not-pairable":1,"gap-in-series":1}});
  expect(report.groups[0].candidateMae).toBe(0);
  expect(report.groups[0].baselineMae).toBeCloseTo(0.4, 10);
  expect(report.groups[1]).toMatchObject({session:sessionOf(20),attempts:1,paired:1,refused:0,coverage:1});
  expect(report.groups[2]).toMatchObject({session:sessionOf(30),attempts:1,paired:0,refused:1,coverage:0});
  expect(report.totals).toEqual({attempts:6,paired:2,refused:4});
  expect(report.candidateMae).toBeNull();
  expect(report.baselineMae).toBeNull();
  const single=reportFuelReplay(attempts.slice(0,4));
  expect(single).toMatchObject({attempts:4,paired:1,refused:3,coverage:0.25,candidateMae:0});
  expect(single.baselineMae).toBeCloseTo(0.4, 10);
  expect(single.groups).toHaveLength(1);
  expect(reportFuelReplay([]).candidateMae).toBeNull();
});