import { setTimeout } from "node:timers/promises";

const token = process.env.MAINTENANCE_TOKEN;
if (!token || token.length < 32) throw new Error("MAINTENANCE_TOKEN must be configured for cleanup");

for (;;) {
  try {
    const response = await fetch("http://app:3000/api/maintenance/cleanup", {
      method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) throw new Error(`Cleanup returned HTTP ${response.status}`);
    await response.arrayBuffer();
  } catch (error) { console.error("EnderChest cleanup will retry:", error instanceof Error ? error.message : "request failed"); }
  await setTimeout(60000);
}
