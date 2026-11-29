import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteJson, readJson } from "./state.mjs";

const UPSTREAM_FILE = "pending-upstream.json";
export const CAPABILITY_CLOCK_FILE = "capability-clock.json";

export async function isNewPrivateState(stateRoot) {
  const missing = await Promise.all([UPSTREAM_FILE, CAPABILITY_CLOCK_FILE].map(async name => {
    try {
      await lstat(join(stateRoot, name));
      return false;
    } catch (error) {
      return error.code === "ENOENT";
    }
  }));
  return missing.every(Boolean);
}

export async function createUpstreamState(stateRoot, initialize) {
  const path = join(stateRoot, UPSTREAM_FILE);
  let active = 0;
  let uncertain = false;
  let broken = false;
  let transitions = Promise.resolve();

  const persist = pending => atomicWriteJson(path, { pending });
  try {
    try {
      const state = await readJson(path, 1024);
      if (typeof state?.pending !== "boolean" || Object.keys(state).length !== 1) {
        throw new Error("Invalid outstanding upstream state");
      }
      uncertain = state.pending;
    } catch (error) {
      if (error.code !== "ENOENT" || !initialize) throw error;
      await persist(false);
    }
  } catch {
    uncertain = broken = true;
  }

  function serialize(change) {
    const transition = transitions.then(change);
    transitions = transition.catch(() => { uncertain = broken = true; });
    return transition;
  }

  return {
    get uncertain() { return uncertain; },
    begin() {
      return serialize(async () => {
        if (broken) throw new Error("Outstanding upstream state unavailable");
        if (active === 0 && !uncertain) await persist(true);
        active++;
      });
    },
    finish(indeterminate) {
      return serialize(async () => {
        uncertain ||= indeterminate;
        active--;
        // A connected request without a completed response may have mutated state.
        // Keep the marker across clean exits and crashes until local recovery.
        if (active === 0 && !uncertain) await persist(false);
      });
    },
  };
}
