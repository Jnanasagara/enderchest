import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("site download links use the corrected release and old links redirect", () => {
  const version = "0.1.5"; // Published downloads remain historical until an explicit release promotion.
  assert.notEqual(version, "0.1.4", "Corrected release needs a distinct version");
  for (const file of ["site/index.html", "site/guide.html"]) {
    const html = readFileSync(file, "utf8");
    assert.ok(html.includes(`/downloads/EnderChest-${version}.zip`));
    assert.ok(html.includes(`/downloads/EnderChest-${version}.tar.gz`));
    assert.ok(!html.includes("/downloads/EnderChest-0.1.4."));
  }
  const config = JSON.parse(readFileSync("site/vercel.json", "utf8"));
  for (const extension of ["zip", "tar.gz"]) {
    assert.ok(config.redirects?.some(rule => rule.source === `/downloads/EnderChest-0.1.4.${extension}` && rule.destination === `/downloads/EnderChest-${version}.${extension}`));
  }
});
