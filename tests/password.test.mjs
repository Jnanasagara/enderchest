import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcrypt";
import passwordModule from "../app/lib/auth/password.ts";
import validationModule from "../app/lib/auth/validation.ts";

const { hashPassword, verifyPassword } = passwordModule;

test("new passwords compare all bytes after the bcrypt boundary", async () => {
  for (const prefix of ["Aa1!".repeat(18), "Aa1!" + "密".repeat(24)]) {
    const password = `${prefix}correct`;
    assert.equal(validationModule.validatePassword(password), null);
    const hash = await hashPassword(password);
    assert.equal(await verifyPassword(password, hash), true);
    assert.equal(await verifyPassword(`${prefix}wrong`, hash), false);
  }
});

test("legacy bcrypt passwords remain usable", async () => {
  const hash = await bcrypt.hash("ExistingPass#1234", 4);
  assert.equal(await verifyPassword("ExistingPass#1234", hash), true);
  assert.equal(await verifyPassword("WrongPass#1234", hash), false);
});

test("password hashes use independent salts and malformed hashes fail closed", async () => {
  assert.notEqual(await hashPassword("ValidPass#1234"), await hashPassword("ValidPass#1234"));
  for (const hash of ["", "scrypt$1$invalid$invalid", "scrypt$1000000$invalid$invalid"]) {
    assert.equal(await verifyPassword("ValidPass#1234", hash), false);
  }
});
