// Executed inside the bot working directory on 3sm-web. Never export credentials.
const fs = require('node:fs');
const { SUPABASE_SERVICE_KEY: key, DISCORD_BOT_TOKEN: token } = require('dotenv').parse(fs.readFileSync('.env'));
const {snapshot, alerts} = JSON.parse(fs.readFileSync(0,'utf8'));
async function publish() {
  if (!snapshot) return false;
  const r = await fetch('https://192.168.50.23:9443/rest/v1/rpc/publish_api_reliability', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(6000),
    headers:{apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
    body:JSON.stringify({p_snapshot:snapshot})
  });
  return r.ok;
}
async function notify() {
  if(!alerts.length) return [];
  const content = ['**3SM API-bewaking**',...alerts.map(x=>`${x.recovery?'🟢 Hersteld':'🔴 Storing'} · ${x.source} · ${x.at}${x.recovery?'':' · '+x.cause}`)].join('\n');
  const endpoint='https://discord.com/api/v10/channels/1489623840681361408/messages';
  const headers={Authorization:`Bot ${token}`,'Content-Type':'application/json'};
  const nonce = require('node:crypto').createHash('sha256').update(content).digest('hex').slice(0,24);
  const r=await fetch(endpoint,{headers,method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),body:JSON.stringify({content,nonce,enforce_nonce:true,allowed_mentions:{parse:[]}})});
  if(!r.ok)return [];
  const {id}=await r.json();
  if(!/^\d+$/.test(id))return [];
  const check=await fetch(`${endpoint}/${id}`,{headers,redirect:'error',signal:AbortSignal.timeout(4000)});
  if(!check.ok || (await check.json()).content!==content)return [];
  return alerts.map(x=>x.id);
}
Promise.all([publish().catch(()=>false),notify().catch(()=>[])]).then(([published,ids])=>console.log(JSON.stringify({published,ids})));
