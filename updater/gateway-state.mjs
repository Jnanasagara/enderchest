import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { clockMilliseconds } from "./releases.mjs";
import { atomicWriteJson, readJson, syncDirectory } from "./state.mjs";

const UPSTREAM_FILE = "pending-upstream.json";
export const CAPABILITY_CLOCK_FILE = "capability-clock.json";

export async function initializeGatewayState(stateRoot) {
  if (!isAbsolute(stateRoot) || stateRoot !== resolve(stateRoot) || stateRoot === sep
      || (await readdir(stateRoot)).length !== 0) {
    throw new Error("Gateway bootstrap requires an empty private state directory");
  }
  const initialState = [
    [UPSTREAM_FILE, { pending: false }],
    [CAPABILITY_CLOCK_FILE, { highWater: clockMilliseconds(Date.now()) }],
  ];
  for (const [name, value] of initialState) {
    // Ordinary startup requires both files. A partial bootstrap is preserved
    // and cannot be overwritten on a subsequent attempt.
    const file = await open(join(stateRoot, name), "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(stateRoot);
  }
}

export async function createUpstreamState(stateRoot) {
  const path = join(stateRoot, UPSTREAM_FILE);
  let active = 0;
  let uncertain = false;
  let broken = false;
  let transitions = Promise.resolve();

  const persist = pending => atomicWriteJson(path, { pending });
  try {
    const state = await readJson(path, 1024);
    if (typeof state?.pending !== "boolean" || Object.keys(state).length !== 1) {
      throw new Error("Invalid outstanding upstream state");
    }
    uncertain = state.pending;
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
