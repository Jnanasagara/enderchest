import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";

test("local installations include the durable deletion retry service", () => {
  const result = spawnSync("docker", ["compose", "--env-file", "docker/env.example", "-f", "docker/docker-compose.yml", "config", "--format", "json"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.ok(config.services.cleanup, "Local instances must retry pending object deletions without a publishing overlay");
  assert.deepEqual(config.services.cleanup.command, ["node", "/app/scripts/cleanup.mjs"]);
  assert.equal(config.services.cleanup.depends_on.app.condition, "service_healthy");
});
