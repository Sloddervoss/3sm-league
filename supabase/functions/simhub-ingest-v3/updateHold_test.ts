import { needsUpdate } from "./updateHold.ts";
Deno.test("hold is opt-in; require a strictly newer installed version", () => {
  const minimum = "0.4.2.2";
  if (needsUpdate(undefined, null)) throw Error("default must not block");
  for (const v of [undefined, null, "", "bad", "0.4.2.0", "0.4.2.1", "0.4.2.1-extra"]) {
    if (!needsUpdate(v, minimum)) throw Error(String(v));
  }
  for (const v of ["0.4.2.2", "0.4.10.0", "0.7.6.11", "1.0.0.0"]) {
    if (needsUpdate(v, minimum)) throw Error(v);
  }
});
