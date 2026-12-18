import { needsUpdate, heldDevices } from "./updateHold.ts";
Deno.test("hold is opt-in; require a strictly newer installed version", () => {
  if (heldDevices.length) throw Error("no production identities in git");
  for (const v of [undefined, null, "", "bad", "0.4.2.0", "0.4.2.1", "0.4.2.1-extra"]) {
    if (!needsUpdate(v)) throw Error(String(v));
  }
  for (const v of ["0.4.2.2", "0.4.10.0", "0.7.6.11", "1.0.0.0"]) {
    if (needsUpdate(v)) throw Error(v);
  }
});
