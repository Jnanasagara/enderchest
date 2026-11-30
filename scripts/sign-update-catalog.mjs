import { createPrivateKey, sign, verify } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCatalog, parseReleasePublicKey } from "../updater/releases.mjs";

export function signUpdateArtifact(payload, { keyId, privateKey, trustedKeys, kind = "catalog", now = Date.now() }) {
  if (!privateKey || !keyId || !Object.hasOwn(trustedKeys ?? {}, keyId)) throw new Error("Signing key and reviewed public key ID required");
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 private key required");
  if (kind === "catalog") parseCatalog(payload, { now });
  else if (kind !== "assets" || !/^(?:[a-f0-9]{64}  [A-Za-z0-9][A-Za-z0-9._-]*\n)+$/.test(payload.toString("utf8"))) throw new Error("Invalid artifact checksum manifest");
  const signature = sign(null, payload, key);
  if (!verify(null, payload, parseReleasePublicKey(trustedKeys[keyId]), signature)) throw new Error("Private signing key does not match reviewed public key");
  return { keyId, signature: signature.toString("base64") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [payloadPath, outputPath, keysPath, keyId, kind = "catalog"] = process.argv.slice(2);
  if (!keyId) throw new Error("Usage: sign-update-catalog.mjs PAYLOAD SIGNATURE TRUSTED_KEYS KEY_ID [catalog|assets]; private key only from ENDER_RELEASE_PRIVATE_KEY");
  const payload = await readFile(payloadPath);
  const signature = signUpdateArtifact(payload, { keyId, kind, trustedKeys: JSON.parse(await readFile(keysPath)), privateKey: process.env.ENDER_RELEASE_PRIVATE_KEY });
  await writeFile(outputPath, JSON.stringify(signature) + "\n", { flag: "wx", mode: 0o644 });
}
