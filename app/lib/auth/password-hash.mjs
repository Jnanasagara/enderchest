import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import bcrypt from "bcrypt";

// Version the encoding so existing bcrypt accounts can still sign in.
const PREFIX = "scrypt$1$";
const OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** @param {string} password @param {Buffer} salt @returns {Promise<Buffer>} */
function derive(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, OPTIONS, (error, key) => error ? reject(error) : resolve(key));
  });
}

/** @param {string} password @returns {Promise<string>} */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `${PREFIX}${salt.toString("hex")}$${key.toString("hex")}`;
}

/** @param {string} password @param {string} hash @returns {Promise<boolean>} */
export async function verifyPassword(password, hash) {
  if (/^\$2[aby]\$\d{2}\$/.test(hash)) return bcrypt.compare(password, hash);
  const match = /^scrypt\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(hash);
  if (!match) return false;
  const key = await derive(password, Buffer.from(match[1], "hex"));
  return timingSafeEqual(key, Buffer.from(match[2], "hex"));
}
