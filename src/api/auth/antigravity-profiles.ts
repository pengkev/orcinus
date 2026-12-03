import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorCode, errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { parseProfile, withCredentialLock, writeTokens } from "./oauth";

const profileName = z.string().refine(name => parseProfile(name).ok);
const registry = z.strictObject({ profiles: z.array(profileName), selected: profileName.nullable() })
  .refine(({ profiles, selected }) => new Set(profiles).size === profiles.length && (selected === null || profiles.includes(selected)));
type Profiles = z.infer<typeof registry>;
const file = () => join(paths.runtime, "auth", "antigravity-profiles.json");

async function read(path: string): Promise<Result<Profiles>> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (errorCode(error) === "ENOENT") return ok({ profiles: [], selected: null });
    return fail(errorMessage(error));
  }
  const json = parseJson(text);
  const parsed = json.ok ? registry.safeParse(json.data) : null;
  if (parsed === null || !parsed.success) return fail(`Invalid Google subscription profiles file: ${path}`);
  return ok({ profiles: parsed.data.profiles.sort(), selected: parsed.data.selected });
}

export async function readAntigravityProfiles(): Promise<Profiles> {
  const registered = await read(file());
  if (!registered.ok) throw new Error(registered.error);
  return registered.data;
}

export async function checkAntigravityProfile(profile: string): Promise<Result<null>> {
  const current = await readAntigravityProfiles();
  if (current.selected === profile) return ok(null);
  return fail(current.profiles.includes(profile) ? `Select /accounts gemini:${profile}.` : `Sign in with /login gemini ${profile}.`);
}

export async function selectAntigravityProfile(name: string | null, existingOnly: boolean, login: (profile: string, switching: boolean) => Promise<Result<null>>, signal: AbortSignal | null): Promise<Result<string>> {
  const path = file();
  const failed = (message: string): Result<string> =>
    fail(signal?.aborted === true ? "Google sign-in was cancelled." : `Could not select the Google subscription profile: ${message}`);
  try {
    return await withCredentialLock(path, async () => {
      if (signal?.aborted === true) return fail("Google sign-in was cancelled.");
      const registered = await read(path);
      if (!registered.ok) return failed(registered.error);
      const current = registered.data;
      const profile = name ?? current.selected ?? "default";
      const parsed = parseProfile(profile);
      if (!parsed.ok) return parsed;
      if (existingOnly && !current.profiles.includes(profile)) return fail(`no account gemini:${profile}; sign in with /login gemini ${profile}`);
      if (existingOnly && current.selected === profile) return ok(profile);
      if (current.selected !== null) await writeTokens(path, { profiles: current.profiles, selected: null });
      const signed = await login(profile, current.selected !== profile && (current.selected !== null || current.profiles.length > 0));
      if (!signed.ok) return signed;
      const profiles = [...new Set([...current.profiles, profile])].sort();
      await writeTokens(path, { profiles, selected: profile }, signal ?? undefined);
      return ok(profile);
    }, signal);
  } catch (error) {
    return failed(errorMessage(error));
  }
}

export async function forgetAntigravityProfile(name: string | null, chatProfile: string | null, logout: () => Promise<Result<null>>, signal: AbortSignal | null): Promise<Result<string>> {
  if (name !== null) {
    const parsed = parseProfile(name);
    if (!parsed.ok) return parsed;
  }
  const path = file();
  const failed = (message: string): Result<string> =>
    fail(signal?.aborted === true ? "Google sign-out was cancelled." : `Could not sign out of Gemini: ${message}`);
  try {
    return await withCredentialLock(path, async () => {
      if (signal?.aborted === true) return fail("Google sign-out was cancelled.");
      const registered = await read(path);
      if (!registered.ok) return failed(registered.error);
      const current = registered.data;
      const profile = name ?? chatProfile ?? current.selected;
      if (profile !== null && !current.profiles.includes(profile) && (name !== null || current.selected !== null))
        return fail(`no saved account gemini:${profile}`);
      if (current.selected === null && name !== null)
        return fail("Orca cannot identify the active Google account. Use /logout gemini without a name to sign out of Google.");
      const native = current.selected === null || current.selected === profile;
      if (native) {
        if (current.selected !== null) await writeTokens(path, { profiles: current.profiles, selected: null });
        const signed = await logout();
        if (!signed.ok) return signed;
      }
      const profiles = current.profiles.filter(p => p !== profile);
      if (profiles.length !== current.profiles.length)
        await writeTokens(path, { profiles, selected: native ? null : current.selected });
      if (profile === null || !current.profiles.includes(profile)) return ok("signed out of Google");
      return ok(native ? `signed out of gemini:${profile}` : `removed saved gemini:${profile}`);
    }, signal);
  } catch (error) {
    return failed(errorMessage(error));
  }
}
