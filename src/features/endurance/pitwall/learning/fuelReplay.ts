/** Offline only. Input is a single authoritative, as-of revision stream; never team fuel_samples. */
import {estimateFuelPerLap} from "../strategy/fuelModel";
import {FUEL_FORECAST_LAP_OFFSET,qualifyFuelRevision,labelFuelForecast,
 type VisibleFuelRevision, type QualifiedFuelObservation,type ProspectiveFuelForecast} from "./fuelEvidence";

interface Issue {id:string; asOf:number; sourceLap:number; baseline:number; baselineVersion:string}
export function freezeFuelReplay(rows:readonly VisibleFuelRevision[], issue:Issue){
 const {sourceLap,asOf,baseline,baselineVersion}=issue;
 if(!Number.isFinite(asOf)||!Number.isSafeInteger(sourceLap)||sourceLap<3||!baselineVersion.trim()||
    !Number.isFinite(baseline)||baseline<.2||baseline>15)return null;
 const laps=new Map<number,QualifiedFuelObservation>();
 const revisions=new Set<string>();
 for(const row of rows){
   if(row.knownAt>asOf)continue;
   const q=qualifyFuelRevision(row);
   if(!q||q.lap>sourceLap)return null;
   const prior=laps.get(q.lap);
   if(prior){if(JSON.stringify(prior)!==JSON.stringify(q))return null;continue;}
   if(revisions.has(q.revision))return null;
   revisions.add(q.revision);laps.set(q.lap,q);
 }
 const sorted=[...laps.values()].sort((a,b)=>a.lap-b.lap);
 const first=sorted[0],last=sorted.at(-1);
 if(!last||last.lap!==sourceLap||sorted.length<3||sorted.length>20)return null;
 const elapsed=sorted.map(q=>q.endedAt-q.startedAt).sort((a,b)=>a-b);
 const typical=elapsed[Math.floor(elapsed.length/2)];
 for(const [i,q] of sorted.entries()){
   if(q.owner!==first.owner||q.device!==first.device||q.policyVersion!==first.policyVersion||
     q.context!==first.context||q.session!==first.session||q.endedAt-q.startedAt<typical*.8||
     q.endedAt-q.startedAt>typical*1.25|| (i && (q.lap!==sorted[i-1].lap+1 || q.startedAt!==sorted[i-1].endedAt))) return null;
 }
 const samples=sorted.map(q=>q.usedLitres);
 const estimate=estimateFuelPerLap(samples,null);
 if(estimate.source!=="measured"||estimate.perLap==null||estimate.rejected)return null;
 const forecast:ProspectiveFuelForecast={id:issue.id,owner:first.owner,device:first.device,policyVersion:first.policyVersion,
   context:first.context,session:first.session,sessionStartedAt:first.startedAt,targetLap:sourceLap+FUEL_FORECAST_LAP_OFFSET,
   knownAt:asOf,previousLitres:last.usedLitres,baselineSamples:samples};
 Object.freeze(samples);
 return Object.freeze({forecast:Object.freeze(forecast),baselineVersion,baseline,candidate:estimate.perLap,
  typical,candidateVersion:"offline-measured-v1",revisions:Object.freeze(sorted.map(q=>q.revision))});
}
export function scoreFuelReplay(issued:ReturnType<typeof freezeFuelReplay>,target:VisibleFuelRevision){
 const label=qualifyFuelRevision(target);
 if(!issued||!label||issued.revisions.includes(label.revision)||!labelFuelForecast(issued.forecast,label))return null;
 const duration=label.endedAt-label.startedAt;
 if(duration<issued.typical*.8||duration>issued.typical*1.25)return null;
 return {context:label.context,session:label.session,version:issued.baselineVersion,id:issued.forecast.id,revision:label.revision,candidateError:label.usedLitres-issued.candidate,baselineError:label.usedLitres-issued.baseline};
}
export function reportFuelReplay(scores:ReadonlyArray<ReturnType<typeof scoreFuelReplay>>){
 const valid=scores.filter(row=>row!==null);
 const pairs=valid.filter(r=>valid.filter(s=>s.id===r.id||s.revision===r.revision).length===1);
 // Never pool different drivers, sessions or baseline versions into a headline number.
 if(pairs.some(p=>p.context!==pairs[0].context||p.session!==pairs[0].session||p.version!==pairs[0].version)){
   throw new Error("Split replay by context, session and baseline version");
 }
 const n=pairs.length;
 const stats=(field:"candidateError"|"baselineError")=>{
   const errors=pairs.map(p=>p[field]);
   return {mae:n?errors.reduce((v,x)=>v+Math.abs(x),0)/n:null,under:errors.filter(x=>x>0).length};
 };
 const c=stats("candidateError"),b=stats("baselineError");
 return {attempts:scores.length,paired:n,refused:scores.length-n,coverage:scores.length?n/scores.length:null,
  candidateMae:c.mae,baselineMae:b.mae,candidateUnder:c.under,baselineUnder:b.under};
}