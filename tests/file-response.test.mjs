import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import responseModule from "../app/lib/storage/file-response.ts";

const { fileResponse } = responseModule;

test("downloads Unicode filenames with an ASCII fallback and UTF-8 extended name", async () => {
  for (const name of ["café.txt", "中文.txt", "हिन्दी.txt", "😀.txt"]) {
    const stream = Readable.from([Buffer.from("hello")]);
    try {
      const response = fileResponse({ name, mime_type: "text/plain", size_bytes: "5" }, stream);
      const disposition = response.headers.get("content-disposition");
      assert.match(disposition, /^attachment; filename="[\x20-\x7e]+";/);
      assert.ok(disposition.endsWith(`filename*=UTF-8''${encodeURIComponent(name)}`));
      assert.equal(await response.text(), "hello");
    } finally { stream.destroy(); }
  }
});

test("safe previews remain inline and header control characters are removed", async () => {
  const stream = Readable.from([Buffer.from("x")]);
  try {
    const response = fileResponse({ name: 'a\r\n"\\.txt', mime_type: "text/plain", size_bytes: "1" }, stream, true);
    assert.match(response.headers.get("content-disposition"), /^inline; filename="a____\.txt";/);
    assert.equal(await response.text(), "x");
  } finally { stream.destroy(); }
});
