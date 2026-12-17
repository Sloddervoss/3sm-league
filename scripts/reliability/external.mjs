// Scheduled off-site check; no public fetch handler or origin credentials.
export async function check(request=fetch){
  const start=Date.now(); let status=null, error=null;
  try {
    const r=await request('https://api.3stripemotorsport.cc/functions/v1/simhub-version?health='+start,
      {redirect:'manual',signal:AbortSignal.timeout(8000),cache:'no-store'});
    status=r.status;
    if(status!==200) error='http';
    else {
      const d=await r.json().catch(()=>null);
      if(!d?.version || !/^[a-f0-9]{64}$/i.test(d.sha256)) error='body';
    }
  }catch(e){error=['TimeoutError','AbortError'].includes(e.name)?'timeout':'unknown';}
  return {ok:error===null,ms:Date.now()-start,dnsMs:null,tlsMs:null,status,error};
}
export default {
  async scheduled(event,env){
    const at=new Date().toISOString();
    const result=await check();
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO checks(at, payload) VALUES (?,?)').bind(at,JSON.stringify(result)),
      env.DB.prepare('DELETE FROM checks WHERE at < ?').bind(new Date(Date.now()-32*86400000).toISOString())
    ]);
  }
};
