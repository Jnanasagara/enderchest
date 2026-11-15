import assert from "node:assert/strict";
import test from "node:test";
import { component } from "./helpers/component.mjs";

test("blank quota is rejected while explicitly entered zero is allowed", async () => {
  const writes = [];
  const h = component("app/admin/admin-client.tsx", async (url, init) => {
    if (init?.method) { writes.push(JSON.parse(init.body)); return {}; }
    return url.endsWith("quotas") ? [{ user_id: "user", email: "test@example.com", allocated_bytes: "1024", used_bytes: "0" }] : [];
  }, { publicAppUrl: null });
  h.button("Storage limits").props.onClick(); h.render(); h.button("Refresh").props.onClick(); await h.settle();
  const edit = value => { h.all().find(n => n.type === "input" && n.props["aria-label"] === "Quota for test@example.com in GB").props.onChange({ target: { value } }); h.render(); };
  edit(""); h.button("Save").props.onClick(); await h.settle(); assert.equal(writes.length, 0);
  edit("0"); h.button("Save").props.onClick(); await h.settle(); assert.equal(writes[0].allocatedBytes, 0);
});

test("older administrator reads cannot undo the displayed result of a suspension", async () => {
  let count = 0, release;
  const active = [{ id: "user", email: "test@example.com", status: "active", is_admin: false }];
  const old = new Promise(resolve => { release = resolve; });
  const h = component("app/admin/admin-client.tsx", async (_url, init) => {
    if (init?.method) return {};
    count++; return count === 1 ? active : count === 2 ? old : [{ ...active[0], status: "disabled" }];
  }, { publicAppUrl: null });
  h.button("Refresh").props.onClick(); await h.settle();
  h.button("Refresh").props.onClick();
  h.button("Suspend").props.onClick(); await h.settle();
  assert.ok(h.button("Activate"));
  release(active); await h.settle(); assert.ok(h.button("Activate"));
});

test("retrying sign-in after registration does not reuse a consumed invitation", async () => {
  let registrations = 0, logins = 0;
  const h = component("app/ui/auth-form.tsx", async url => {
    if (url.endsWith("register")) { registrations++; if (registrations > 1) throw new Error("Invite already used"); }
    if (url.endsWith("login") && ++logins === 1) throw new Error("Temporary sign-in failure");
    return {};
  }, { mode: "register", initialInvite: "invite" });
  for (const [type, value] of [["email", "new@example.com"], ["password", "ValidPass#1234"]]) {
    h.all().find(n => n.type === "input" && n.props.type === type).props.onChange({ target: { value } }); h.render();
  }
  await h.all().find(n => n.type === "form").props.onSubmit({ preventDefault() {} }); h.render();
  assert.ok(h.button("Sign in"));
  await h.all().find(n => n.type === "form").props.onSubmit({ preventDefault() {} }); h.render();
  assert.equal(registrations, 1); assert.equal(logins, 2); assert.deepEqual(h.router.paths, ["/"]);
});

test("a mutation completing after tab navigation refreshes the visible tab", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const reads = [];
  const h = component("app/admin/admin-client.tsx", async (url, init) => {
    if (init?.method) return pending;
    reads.push(url);
    return url.endsWith("quotas") ? [{ user_id: "user", email: "test@example.com", allocated_bytes: "1024", used_bytes: "0" }] : [{ id: "user", email: "test@example.com", status: "active", is_admin: false }];
  }, { publicAppUrl: null });
  h.button("Refresh").props.onClick(); await h.settle(); h.button("Suspend").props.onClick();
  h.button("Storage limits").props.onClick(); h.render(); h.button("Refresh").props.onClick(); await h.settle();
  release({}); await h.settle(); assert.equal(reads.at(-1), "/api/admin/quotas");
});
