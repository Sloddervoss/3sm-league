-- Run as migration owner only, after migration and BEFORE replacing the live Edge.
-- Supply the previous host selection through a parameterized set_config in this transaction.
DO $$
DECLARE
  fingerprint text := current_setting('simhub.legacy_digest', true);
  target uuid;
BEGIN
  LOCK TABLE simhub_updates.holds, simhub_updates.policy IN EXCLUSIVE MODE;
  IF fingerprint IS NULL OR fingerprint !~ '^[0-9a-f]{64}$' OR EXISTS (SELECT FROM simhub_updates.holds)
     OR NOT EXISTS (SELECT FROM simhub_updates.policy WHERE minimum IS NULL AND recommended IS NULL)
  THEN RAISE EXCEPTION 'unexpected import precondition'; END IF;
  SELECT id INTO STRICT target FROM public.simhub_devices
    WHERE encode(sha256(convert_to(id::text,'UTF8')),'hex') = fingerprint
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) FOR SHARE;
  -- First 4-part version strictly greater than 0.4.2.1.
  INSERT INTO simhub_updates.holds VALUES(target,'0.4.2.2');
  IF (SELECT count(*) FROM public.simhub_ingest_devices WHERE minimum IS NOT NULL) <> 1
    OR NOT EXISTS (SELECT FROM public.simhub_ingest_devices WHERE id=target AND minimum='0.4.2.2')
  THEN RAISE EXCEPTION 'hold verification failed'; END IF;
END $$;
