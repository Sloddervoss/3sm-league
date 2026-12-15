// Local offline A/B replay. Never ingest raw identities or synthesize missing samples.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const ts = require('typescript');
const [source, previous, mode] = process.argv.slice(2);
assert(['accelerated', 'realtime'].includes(mode));
const root = path.resolve(__dirname, '../..');
const input = fs.readFileSync(source);
const rows = JSON.parse(input);
const keys = 'kind atms rx lap ms0 f0 f1 added pit mgap'.split(' ').sort();
const num = x => Number.isFinite(x) && x >= 0;
let last = 0, lap = 0, end = 0, entry = null, exit = null, service = null, fill = null;
assert(Array.isArray(rows) && rows.length > 0);
for (const x of rows) {
  assert.deepEqual(Object.keys(x).sort(),keys);
  assert([x.atms,x.rx].every(t => Number.isSafeInteger(t) && t >= 0));
  assert(x.rx >= last && x.atms <= x.rx && x.rx <= 86400000);
  last = x.rx;
  if (x.kind === 'lap') {
    assert(x.lap === ++lap && x.ms0 === end && x.atms > end);
    assert(num(x.mgap) && x.mgap < 1 && num(x.f0) && num(x.f1));
    assert([null, true, false].includes(x.pit));
    if (x.added !== null) {
      assert(num(x.added));
      if (x.added > 0) { assert(!fill && x.pit === true); fill = x; }
    }
    end = x.atms;
  } else {
    for (const k of keys) if (!['kind','rx','atms'].includes(k)) assert.equal(x[k],null);
    if (x.kind === 'pit_in') { assert.equal(entry,null); entry=x.atms; }
    else if (x.kind === 'pit_out') { assert.equal(exit,null); exit=x.atms; }
    else { assert.equal(x.kind,'pit_service_completed'); assert.equal(service,null); service=x.atms; }
  }
}
assert(lap >= 3 && fill && entry != null && exit != null && service != null);
assert(entry > 0 && entry < service && service <= exit && exit <= end && fill.ms0 <= service && service <= fill.atms);
// Load the checked-out pure TypeScript engines, not a copy of their formulas.
require.extensions['.ts'] = (mod,file) => mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},fileName:file
}).outputText,file);
function engine(dir) {
  const git = (...args) => execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
  assert.equal(git('status','--porcelain'),'');
  const sha=git('rev-parse','HEAD');
  const base = path.resolve(dir,'src/features/endurance/pitwall/strategy');
  const { buildStrategySnapshot }=require(path.join(base,'snapshot.ts'));
  const { advise }=require(path.join(base,'advise.ts'));
  return {sha, run(data) {
    const t=performance.now();
    const a=advise(buildStrategySnapshot(structuredClone(data)));
    return {decision:a.decision,reason:a.reasonCode,add:a.fuelToAddLitres,tank:a.fuel.tankLitres,ms:performance.now()-t};
  }, check:()=>assert.equal(git('rev-parse','HEAD'),sha)};
}
async function main(){
  const before=engine(previous),after=engine(root);
  assert.notEqual(before.sha,after.sha);
  const epoch=Date.UTC(2000,0,1);
  console.log(JSON.stringify({kind:'metadata',mode,sha256:createHash('sha256').update(input).digest('hex'),before:before.sha,after:after.sha,unit:'archived lap summary and pit event, not live frames'}));
  const start=performance.now();let maxDrift=0, count=0;
  for(const x of rows){
    if(mode==='realtime') await delay(Math.max(0,x.rx-(performance.now()-start)));
    const drift=performance.now()-start-x.rx;
    if(mode==='realtime')maxDrift=Math.max(maxDrift,Math.abs(drift));
    const result={kind:x.kind,at:x.atms,received:x.rx,elapsed:Math.round(performance.now()-start),heap:process.memoryUsage().heapUsed};
    if(x.kind==='lap'){
      // Do not infer a rate, race duration, finish or no-refuel state from incomplete evidence.
      const data={strategy:null,nowMs:epoch+x.rx,v3:{capturedAt:new Date(epoch+x.atms).toISOString(),
        timing:{completedLaps:x.lap},fuel:{fuelLitres:x.f1}}};
      result.before=before.run(data);result.after=after.run(data);count++;
      assert.equal(result.after.tank,x.f1);assert.equal(result.after.decision,'NO_ADVICE');assert.equal(result.after.add,null);
    }
    console.log(JSON.stringify(result));
  }
  before.check();after.check();
  assert(maxDrift<1000);
  console.log(JSON.stringify({kind:'summary',laps:count,events:rows.length-count,elapsed:Math.round(performance.now()-start),maxDrift:mode==='realtime'?maxDrift:null,pitMs:exit-entry,observedAdded:fill.added,netTankChange:fill.f1-fill.f0}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
