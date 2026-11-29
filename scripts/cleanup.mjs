import { setTimeout } from "node:timers/promises";

const token = process.env.MAINTENANCE_TOKEN;
if (!token || token.length < 32) throw new Error("MAINTENANCE_TOKEN must be configured for cleanup");

const configuredOrigin = process.env.ENDER_CLEANUP_ORIGIN ?? "http://app:3000";
const origin = new URL(configuredOrigin);
if (origin.protocol !== "http:" || origin.username || origin.password || origin.pathname !== "/"
    || origin.search || origin.hash || configuredOrigin.replace(/\/$/, "") !== origin.origin) {
  throw new Error("Invalid cleanup HTTP origin");
}

for (;;) {
  try {
    const response = await fetch(new URL("/api/maintenance/cleanup", origin), {
      redirect: "error",
      method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) throw new Error(`Cleanup returned HTTP ${response.status}`);
    await response.arrayBuffer();
  } catch (error) { console.error("EnderChest cleanup will retry:", error instanceof Error ? error.message : "request failed"); }
  await setTimeout(60000);
}
