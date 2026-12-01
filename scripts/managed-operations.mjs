import { isDeepStrictEqual } from "node:util";
import { CONTAINER_ID } from "../updater/docker.mjs";
import { manualBackupName, manualBackupSpec } from "../updater/engine-registration.mjs";

// Caller has already authenticated the original against private registration.
// The one-shot takes the worker's journal flock and checks idle state again.
export async function runManualCoordinator(docker, worker, workerName, platform) {
  const name = manualBackupName(workerName);
  if (!worker.State.Running || await docker.container(name)) throw new Error("Backup coordinator is busy or the worker is stopped");
  const spec = manualBackupSpec(worker);
  let oneShot;
  try {
    await stopGracefully(docker,worker.Id);
    const created = await docker.create(name, spec, platform);
    if (!CONTAINER_ID.test(created?.Id)) throw new Error("Invalid backup coordinator identity");
    oneShot = created.Id;
    await docker.start(oneShot);
    const result = await docker.json("POST", "/containers/" + oneShot + "/wait", undefined, { timeout: 24 * 60 * 60_000 });
    if (result?.StatusCode !== 0) throw new Error("Backup refused or incomplete. Check local recovery state.");
    return await docker.logs(oneShot, 4096);
  } finally {
    try {
      if (oneShot) {
        const done = await docker.container(oneShot);
        if (done?.Id === oneShot && done.Name === "/" + name && done.Image === worker.Image
          && done.State.Status === "exited" && isDeepStrictEqual(done.Config.Cmd, spec.Cmd)
          && isDeepStrictEqual(done.Config.Labels, spec.Labels)) await docker.remove(oneShot);
      }
    } finally { await docker.start(worker.Id); }
  }
}

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostname } from "node:os";
import { DockerClient } from "../updater/docker.mjs";
import { assertRegistered, containerFingerprint, ROLES, MANUAL_BACKUP_FILE } from "../updater/engine-registration.mjs";
import { readJson } from "../updater/state.mjs";
import { assertRecoveryJournal, idleJournalVersion, lockJournal } from "../updater/controller.mjs";
import { lstat } from "node:fs/promises";
import { paths } from "./bootstrap-policy.mjs";
import { runIsolated, stopGracefully } from "./bootstrap-container.mjs";
import { apiMount, bind } from "./bootstrap-compose.mjs";

async function assertIdle(config, recovery = false) {
  if (await lstat(join(config.paths.journal,MANUAL_BACKUP_FILE)).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;})) {
    throw new Error("A manual backup or recovery is unfinished");
  }
  if (recovery) await assertRecoveryJournal(config);
  else await idleJournalVersion(config);
}

export async function runManagedOperation(command,plan,config,docker=new DockerClient()) {
  if (plan?.stage!=="active") throw new Error("Managed adoption is incomplete; rerun enable-updates with the original reviewed release");
  if (!["check","health","start","publish","backup","recovery-image","recovery"].includes(command)) throw new Error("Unknown managed operation");
  if ((await docker.info()).ID!==config.engine.dockerId) throw new Error("Selected Docker Engine changed");
  const recovery = ["recovery-image","recovery"].includes(command);
  // This read-only check avoids interrupting a known active job. The same
  // journal is checked again under flock after stopping to close the race.
  if (!["check","health"].includes(command)) await assertIdle(config, recovery);
  const selected=recovery ? null : await readJson(join(config.engine.selectionRoot,"selection.json"),4096);
  if (selected && selected.installationId!==config.installationId) throw new Error("Selection identity differs from registration");
  const services={};
  for (const role of recovery ? ["worker"] : ROLES) {
    const c=await docker.container(config.engine.services[role].name);
    assertRegistered(c,role,config.engine,config.installationId);
    if (["app","cleanup"].includes(role) && c.Config.Image!==selected.image) throw new Error("Selected application image differs from installed services");
    services[role]=c;
  }
  if (command==="backup") {
    process.stdout.write(await runManualCoordinator(docker,services.worker,config.engine.services.worker.name,config.platform));
    return;
  }
  if (["check","health"].includes(command)) {
    for (const role of ROLES) {
      const c=services[role];
      if (!c.State.Running || c.State.Health && c.State.Health.Status!=="healthy") throw new Error("Managed services are not healthy");
    }
    return;
  }
  const worker=services.worker;
  if (recovery && (plan.installationId !== config.installationId || worker.Config.Image !== plan.release?.worker)) {
    throw new Error("Recovery toolkit or installation differs from registration");
  }
  try {
    await stopGracefully(docker,worker.Id);
    const lock=await lockJournal(config.paths.journal);
    try {
      await assertIdle(config, recovery);
      if (recovery) {
        // Verify the entire private backup before returning its previous image.
        // Restoration itself is always an explicit isolated recovery action.
        const jobId=process.env.ENDER_RECOVERY_JOB;
        await runIsolated(docker,plan,{cmd:["scripts/bootstrap-helper.mjs",command],output:true,
          env:["ENDER_RECOVERY_JOB="+(jobId??"")],mounts:[apiMount(bind(plan.paths.backups,paths.backups)),apiMount(bind(plan.paths.private,"/managed")),apiMount(bind("/var/run/docker.sock","/var/run/docker.sock",false))]})
          .then(bytes=>process.stdout.write(bytes));
        return;
      }
      if (command==="publish" && !plan.services.app.environment.PUBLIC_APP_URL) {
        throw new Error("Managed public address was not configured before adoption. Configure it through a reviewed local re-registration; source publishing is disabled.");
      }
      for (const role of ["postgres","garage","gateway","app","cleanup"]) {
        if (!services[role].State.Running) await docker.start(services[role].Id);
      }
      if (command==="publish" && plan.caddy) {
        const c=await docker.container(plan.ids.caddy);
        if (!c || c.Config.Labels?.["io.enderchest.installation"]!==config.installationId
          || c.Config.Image!==plan.caddy.image || containerFingerprint(c)!==plan.fingerprints.caddy) throw new Error("Managed public proxy changed");
        if (!c.State.Running) await docker.start(c.Id);
      }
    } finally {await lock.close();}
  } finally {await docker.start(worker.Id);}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const plan=await readJson("/managed/intent.json",4*1024*1024);
    const self=await new DockerClient().container(hostname());
    if (self.Config.Image!==plan.release.worker) throw new Error("Unreviewed managed operations toolkit");
    const config=await readJson("/managed/config/config.json",1024*1024);
    // Rebase only the local toolkit's reads; persisted worker registration is
    // unchanged and the one-shot still reads its original mounted config.
    const local={...config,paths:{...config.paths,journal:"/managed/journal"},
      engine:{...config.engine,selectionRoot:"/managed/selection"}};
    await runManagedOperation(process.argv[2],plan,local);
    if (!["recovery-image","recovery"].includes(process.argv[2])) process.stdout.write("Managed "+process.argv[2]+" completed using the durable selection.\n");
  } catch(e) {process.stderr.write("Managed operation stopped: "+e.message+"\n");process.exitCode=1;}
}
