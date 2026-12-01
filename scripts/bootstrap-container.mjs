import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { CONTAINER_ID } from "../updater/docker.mjs";
import { INSTALLATION_LABEL } from "../updater/engine-registration.mjs";

// Task 6 stops must never schedule SIGKILL. A bounded client wait may expire
// while Engine is still waiting for graceful shutdown; that outcome is held
// for manual inspection, never treated as proof that the writer stopped.
export async function stopGracefully(docker, id, { timeout = 45_000 } = {}) {
  try {
    if (!CONTAINER_ID.test(id)) throw new Error("Invalid container identity");
    let container = await docker.container(id);
    if (container?.Id !== id) throw new Error("Container identity changed");
    if (container.State?.Running === true) {
      await docker.json("POST", "/containers/" + id + "/stop?t=-1", undefined, { timeout });
      container = await docker.container(id);
    }
    if (container?.Id !== id || container.State?.Running !== false || container.State.Status !== "exited"
      || container.State.ExitCode === 137 || container.State.OOMKilled) throw new Error("Clean stopped state was not proved");
    return container;
  } catch (cause) {
    throw new Error("Graceful stop is unproven; preserved state requires manual inspection", { cause });
  }
}

export async function runIsolated(docker, plan, { image = plan.release.worker, cmd, entrypoint, mounts = [], env = [],
  network = "none", user, capAdd = [], output = false }) {
  const name = "enderchest-bootstrap-"+randomUUID();
  const spec = {Image:image,Entrypoint:entrypoint ?? ["node"],Cmd:cmd,
    Labels:{[INSTALLATION_LABEL]:plan.installationId,"io.enderchest.bootstrap":name},Env:env,
    HostConfig:{NetworkMode:network,Mounts:mounts,RestartPolicy:{Name:"no"},
      SecurityOpt:["no-new-privileges"],CapDrop:["ALL"],CapAdd:capAdd},...(user ? {User:user}:{})};
  const {Id} = await docker.create(name,spec,plan.platform);
  if (!CONTAINER_ID.test(Id)) throw new Error("Bootstrap helper identity unavailable");
  try {
    await docker.start(Id);
    const result = await docker.json("POST","/containers/"+Id+"/wait",undefined,{timeout:24 * 60 * 60_000});
    if (result?.StatusCode !== 0) throw new Error("An isolated bootstrap check failed. The adoption record was preserved.");
    return output ? await docker.logs(Id,1024*1024) : null;
  } finally {
    const own = await docker.container(Id);
    if (own?.Id === Id && own.Name === "/"+name && own.State.Running === false
      && own.Config.Labels?.["io.enderchest.bootstrap"] === name) await docker.remove(Id);
  }
}

export async function waitHealthy(docker,id) {
  for (let i=0;i<90;i++) {
    const state = (await docker.container(id))?.State;
    if (!state?.Running || state.Health?.Status === "unhealthy") break;
    if (state.Health?.Status === "healthy") return;
    await setTimeout(1000);
  }
  throw new Error("Registered container did not become healthy");
}
