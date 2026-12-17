import { createSupabaseStep } from './supabaseStep.js';
import { netwerkFoutSoort, NETWERK_WACHT_MS } from './teamSync.js';

// Alleen voor de drie team-reads en het opruimen van gebruikte/verlopen tokens.
// Geen automatische replay van Discord-acties of willekeurige databasewrites.
export function createRecovery({ ms, waits = NETWERK_WACHT_MS, warn = console.warn, health } = {}) {
  const step = createSupabaseStep({ ms, log: () => {} });
  const paused = () => ({ data: null, error: new Error('taak niet meer actief') });
  const wait = delay => new Promise(resolve => setTimeout(resolve, delay));

  async function attempt(label, query, active) {
    if (!active()) return paused();
    const result = await step(label, async signal => query(signal));
    if (!active()) return paused();
    const status = Number(result?.status || result?.error?.status);
    if (result && !result.error && !(status >= 400)) {
      await health?.recordSuccess(label);
      return result;
    }
    const temporary = status >= 400 ? status >= 500 && status < 600 : !!netwerkFoutSoort(result?.error);
    const reason = status >= 400 ? `HTTP ${status}` : temporary ? 'netwerkfout of timeout' : 'databasefout';
    if (temporary) await health?.recordFailure(label, reason);
    return { data: null, error: new Error(reason), temporary };
  }

  async function read(label, query, active) {
    for (let i = 0; ; i++) {
      const result = await attempt(label, query, active);
      if (!result.temporary || i >= waits.length || !active()) return result;
      warn(`[bot] ${label}: ${result.error.message}, nieuwe poging ${i + 2}`);
      await wait(waits[i]);
    }
  }

  async function cleanup(db, active) {
    const filter = `used.eq.true,expires_at.lt.${new Date().toISOString()}`;
    const remove = signal => db.from('discord_link_tokens').delete().or(filter).abortSignal(signal);
    const result = await attempt('token cleanup', remove, active);
    if (!result.temporary || !active()) return result;
    // De DELETE kan al gecommit zijn. Controleer zonder tokenwaarden op te halen.
    await wait(waits[0]);
    const check = await read('token cleanup controle', signal => db.from('discord_link_tokens')
      .select('*', { count: 'exact', head: true }).or(filter).abortSignal(signal), active);
    if (check.error || !Number.isSafeInteger(check.count) || check.count < 0) return result;
    if (check.count === 0) return { error: null };
    return attempt('token cleanup herhaling', remove, active);
  }
  return { read, cleanup };
}
