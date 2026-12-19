import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it } from "vitest";
import { useEnduranceActor } from "@/features/endurance/core/ActorContext";
import { EnduranceActorProvider } from "@/features/endurance/core/EnduranceActorProvider";
import { EnduranceStoreProvider } from "@/features/endurance/core/EnduranceStore";
import { useEnduranceStore } from "@/features/endurance/core/enduranceStoreContext";
import { ENDURANCE_STORAGE_KEY } from "@/features/endurance/core/types";

afterEach(() => localStorage.removeItem(ENDURANCE_STORAGE_KEY));

it("keeps actor selection separate from the persisted local persona", () => {
  const names = new Map([["driver", "Driver"]]);
  const { result, unmount } = renderHook(() => ({ actor: useEnduranceActor(), store: useEnduranceStore() }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <EnduranceStoreProvider>
        <EnduranceActorProvider selfId="self" names={names}>{children}</EnduranceActorProvider>
      </EnduranceStoreProvider>
    ),
  });
  expect(result.current.actor.actorId).toBe("self");
  expect(result.current.actor.displayName("self")).toBe("Ik (jij)");
  expect(result.current.actor.displayName("driver")).toBe("Driver");
  const initial = result.current.store.activePersona.id;
  act(() => result.current.actor.setActorId("driver"));
  expect(result.current.actor.actorId).toBe("driver");
  expect(result.current.store.activePersona.id).toBe(initial);
  const other = result.current.store.state.personas.find(({ id }) => id !== initial);
  if (!other) throw new Error("Expected a second persona in the local seed");
  act(() => result.current.store.dispatch({ type: "set_active_persona", personaId: other.id }));
  expect(result.current.store.activePersona.id).toBe(other.id);
  expect(result.current.actor.actorId).toBe("driver");
  unmount();
  const restored = renderHook(useEnduranceStore, { wrapper: EnduranceStoreProvider });
  expect(restored.result.current.activePersona.id).toBe(other.id);
});
