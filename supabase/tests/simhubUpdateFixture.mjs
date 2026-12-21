// Disposable SQL fixture shared with the offline browser contract. No remote client.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

export async function createPolicyFixture() {
  const db = await PGlite.create();
  const [user, admin, held, sibling, other] = Array.from({ length: 5 }, () => randomUUID());
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE pitwall_learning_worker;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role,pitwall_learning_worker;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role,pitwall_learning_worker;
    CREATE SCHEMA auth;
    CREATE TYPE public.app_role AS ENUM ('super_admin');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT current_setting('test.uid',true)::uuid$$;
    CREATE FUNCTION public.has_role(uuid,public.app_role) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${admin}'::uuid$$;
    CREATE FUNCTION public.can_manage_simhub() RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('test.manage',true)::boolean$$;
    CREATE TABLE public.simhub_devices(id uuid PRIMARY KEY,owner_user_id uuid,token_hash text UNIQUE,
      race_id uuid, team_id uuid, endurance_event_id uuid, endurance_team_id uuid, device_status text,
      device_role text, revoked_at timestamptz, connector_id text, device_name text, expires_at timestamptz);
    CREATE TABLE public.simhub_device_health(device_id uuid PRIMARY KEY, connector_version text, received_at timestamptz DEFAULT now());
    CREATE TABLE public.simhub_telemetry_latest(LIKE public.simhub_device_health INCLUDING ALL);
    INSERT INTO public.simhub_devices(id,owner_user_id,token_hash) VALUES
      ('${held}','${user}',repeat('a',64)), ('${sibling}','${user}',repeat('b',64)), ('${other}','${admin}',repeat('c',64));
    INSERT INTO public.simhub_devices(id,owner_user_id,revoked_at) VALUES(gen_random_uuid(),'${user}',now());
    INSERT INTO public.simhub_devices(id,owner_user_id,expires_at) VALUES(gen_random_uuid(),'${user}',now()-interval '1 hour');
    INSERT INTO public.simhub_device_health(device_id,connector_version) VALUES ('${held}','0.4.2.1'), ('${sibling}','0.4.2.1');
  `);
  await db.exec(await readFile(new URL('../migrations/20261219030000_simhub_update_policy.sql',import.meta.url),'utf8'));
  return { db, user, admin, held, sibling, other };
}