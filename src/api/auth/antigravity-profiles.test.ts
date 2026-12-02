import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ok, fail, paths } from "../../config";
import { checkAntigravityProfile, forgetAntigravityProfile, readAntigravityProfiles, selectAntigravityProfile } from "./antigravity-profiles";

const signIn = (name: string) => selectAntigravityProfile(name, false, async () => ok(null));
let home: string;
let previous: string | undefined;
const file = () => join(paths.runtime, "auth", "antigravity-profiles.json");
beforeEach(async () => {
  previous = process.env.ORCA_HOME;
  home = await mkdtemp(join(tmpdir(), "orca-gemini-labels-"));
  process.env.ORCA_HOME = home;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.ORCA_HOME; else process.env.ORCA_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

test("missing subscription profiles are empty and invalid names leave the registry absent", async () => {
  expect(await readAntigravityProfiles()).toEqual({ profiles: [], selected: null });
  for (const name of ["", "../work", "env"]) expect((await signIn(name)).ok).toBe(false);
  expect(await Bun.file(file()).exists()).toBe(false);
});

test("concurrent subscription logins preserve every profile and reselect an existing name", async () => {
  const names = ["work", "personal", "default", "work"];
  const saved = await Promise.all(names.map(signIn));
  expect(saved.every(result => result.ok)).toBe(true);
  expect((await readAntigravityProfiles()).profiles).toEqual(["default", "personal", "work"]);
  expect((await signIn("personal")).ok).toBe(true);
  const expected = { profiles: ["default", "personal", "work"], selected: "personal" };
  expect(await readAntigravityProfiles()).toEqual(expected);
  expect(await Bun.file(file()).json()).toEqual(expected);
  expect((await stat(file())).mode & 0o777).toBe(0o600);
});

test("a cancelled native account change clears the active identity and keeps saved accounts available", async () => {
  await signIn("work");
  await signIn("personal");
  const result = await selectAntigravityProfile("work", true, async () => {
    expect(await readAntigravityProfiles()).toEqual({ profiles: ["personal", "work"], selected: null });
    return fail("sign-in cancelled");
  });
  expect(result).toEqual(fail("sign-in cancelled"));
  expect((await readAntigravityProfiles()).selected).toBeNull();
  let calls = 0;
  const login = async () => { calls++; return ok(null); };
  expect(await selectAntigravityProfile("personal", true, login)).toEqual(ok("personal"));
  expect(await selectAntigravityProfile("personal", true, login)).toEqual(ok("personal"));
  expect(calls).toBe(1);
});

test("cancellation after the native handover prevents saving the requested identity", async () => {
  await signIn("work");
  const abort = new AbortController();
  const result = await selectAntigravityProfile("personal", false, async () => {
    abort.abort();
    return ok(null);
  }, abort.signal);
  expect(result).toEqual(fail("Gemini sign-in was cancelled."));
  expect(await readAntigravityProfiles()).toEqual({ profiles: ["work"], selected: null });
});

test("overlapping alias switches serialize the native account handoff", async () => {
  await signIn("old");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = selectAntigravityProfile("first", false, async name => {
    order.push(name);
    started.resolve();
    await release.promise;
    order.push("first finished");
    return ok(null);
  });
  await started.promise;
  const second = selectAntigravityProfile("second", false, async name => { order.push(name); return ok(null); });
  const activeDuringLogin = (await readAntigravityProfiles()).selected;
  release.resolve();
  expect(await Promise.all([first, second])).toEqual([ok("first"), ok("second")]);
  expect(activeDuringLogin).toBeNull();
  expect(order).toEqual(["first", "first finished", "second"]);
  expect(await readAntigravityProfiles()).toEqual({ profiles: ["first", "old", "second"], selected: "second" });
});

test("signing out removes only the requested label and calls Google only for the active account", async () => {
  await signIn("work");
  await signIn("personal");
  let calls = 0;
  const logout = async () => { calls++; return ok(null); };
  expect(await forgetAntigravityProfile("bad/name", null, logout)).toEqual(fail("profile must be 1–64 letters, numbers, dots, underscores or hyphens, start with a letter or number, and not be 'env'."));
  expect(await forgetAntigravityProfile("missing", null, logout)).toEqual(fail("no saved account gemini:missing"));
  expect(await forgetAntigravityProfile(null, "work", logout)).toEqual(ok("removed saved gemini:work"));
  expect(await checkAntigravityProfile("personal")).toEqual(ok(null));
  expect(calls).toBe(0);
  expect(await forgetAntigravityProfile(null, null, logout)).toEqual(ok("signed out of gemini:personal"));
  expect(calls).toBe(1);
  expect(await readAntigravityProfiles()).toEqual({ profiles: [], selected: null });
  expect(await checkAntigravityProfile("personal")).toEqual(fail("Sign in with /login gemini personal."));
});

test("a failed native logout preserves saved labels and requires an explicit native retry for an unknown identity", async () => {
  await signIn("work");
  await signIn("personal");
  const failure = await forgetAntigravityProfile("personal", null, async () => fail("native sign-out failed"));
  expect(failure).toEqual(fail("native sign-out failed"));
  expect(await readAntigravityProfiles()).toEqual({ profiles: ["personal", "work"], selected: null });
  expect(await checkAntigravityProfile("personal")).toEqual(fail("Select /accounts gemini:personal."));
  let completed = 0;
  const logout = async () => { completed++; return ok(null); };
  expect((await forgetAntigravityProfile("work", null, logout)).ok).toBe(false);
  expect(completed).toBe(0);
  expect(await forgetAntigravityProfile(null, "personal", logout)).toEqual(ok("signed out of gemini:personal"));
  expect(completed).toBe(1);
  expect(await readAntigravityProfiles()).toEqual({ profiles: ["work"], selected: null });
});

test("switching known aliases requires native sign-out before a new sign-in", async () => {
  await signIn("personal");
  const flags: boolean[] = [];
  const login = async (_name: string, switching: boolean) => { flags.push(switching); return ok(null); };
  await selectAntigravityProfile("work", false, login);
  await selectAntigravityProfile("work", false, login);
  await selectAntigravityProfile("personal", true, login);
  expect(flags).toEqual([true, false, true]);
});

test("a damaged subscription registry is reported and preserved", async () => {
  await mkdir(dirname(file()), { recursive: true });
  for (const invalid of [
    "{", JSON.stringify({ profiles: ["work"], selected: "other" }),
    JSON.stringify({ profiles: ["bad/name"], selected: null }), JSON.stringify({ profiles: ["work", "work"], selected: "work" }),
  ]) {
    await writeFile(file(), invalid);
    await expect(readAntigravityProfiles()).rejects.toThrow("Invalid Gemini subscription profiles file");
    const saved = await signIn("work");
    expect(saved.ok ? "" : saved.error).toContain("Invalid Gemini subscription profiles file");
    expect(await readFile(file(), "utf8")).toBe(invalid);
  }
});
