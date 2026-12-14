import { parseStopEvidence } from './stopEvidence.ts';
import { parseCapabilities } from './simhubExtensions.ts';

Deno.test('stop evidence is bound to the driver, transport and sample', () => {
  const frame = { protocolVersion:3, transportSessionId:'t', sequence:2,
    identity:{carId:'c', trackId:4,currentDriverId:'d'}, timing:{completedLaps:3}, fuel:{fuelLitres:6},
    session:{observedSessionId:'s',sessionTimeSeconds:123,sessionState:'racing',sessionType:'Race',isInCar:true,pitLaneOpen:true},
    track:{onPitRoad:false,lapDistancePct:0.22} };
  const v = {revision:1,transportSessionId:'t',sequence:2,...frame.identity,...frame.timing,...frame.fuel,
    observedSessionId:'s',sessionTimeSeconds:123,lapDistancePct:0.22,fuelLevelPct:0.06,driverCarFuelMaxLtr:100,
    driverCarMaxFuelPct:1,classMaxFuelPct:1,driverPitTrkPct:null,entryPct:null,exitPct:null,stallPct:null,visitEndSeconds:null};
  if (!parseStopEvidence(v, frame)) throw Error('valid sample lost');
  for (const patch of [{sequence:1},{currentDriverId:'b'},{entryPct:Infinity},{stallPct:'0'},{fuelFillStepLitres:1},{exitPct:-1}]) {
    if (parseStopEvidence({...v,...patch},frame)) throw Error('invalid sample accepted');
  }
});
Deno.test('capabilities accept named DTO or map, not mixed or arbitrary root members', () => {
  for (const fields of [{stopEvidence:1},{supported:{stopEvidence:1}}]) {
    if (parseCapabilities({revision:1,...fields})?.supported.stopEvidence !== 1) throw Error('missing capability');
  }
  for (const fields of [{stopEvidence:1,supported:{}},{unknownKey:1}]) {
    try { parseCapabilities({revision:1,...fields}); } catch { continue; }
    throw Error('accepted ambiguous capability');
  }
});
