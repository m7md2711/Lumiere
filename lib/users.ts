import { cache } from "react";
import { db } from "./supabase";
import { hashPassword, passwordVersion, verifyPassword } from "./password";
import { getBranches } from "./cases";
import { isCallCentreBranch } from "./sources";

/**
 * One login per branch, each seeing only its own cases, alongside the single
 * admin who sees everything. Records live in app_settings rather than their own
 * table so no migration is needed on a database that is already live.
 *
 * Only hashes are stored. The plaintext is shown to the admin once, at the
 * moment it is generated, and never again.
 */
const KEY = "branch_users";

export type BranchUser = {
  username: string;
  hash: string;
  branchId: string;
  branchCode: string;
  branchName: string;
  updatedAt: string;
};

type Store = Record<string, BranchUser>;

/** "Al Ain Ladies Club" -> "AlAinLadiesClub", for the password. */
export function pascalName(name: string): string {
  return name.replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).filter(Boolean).join("");
}

/** The same, lowercased, for the username staff actually type. */
export function usernameForBranch(name: string): string {
  return pascalName(name).toLowerCase();
}

/**
 * The clinic's pattern lives in the environment, not the source: branch names
 * are printed on public posters, so a pattern committed to a public repository
 * would hand out every branch password. With no template set, each branch gets
 * a random password instead — less memorable, and far safer.
 */
export function generatePassword(branchName: string): string {
  const template = process.env.BRANCH_PASS_TEMPLATE ?? "";
  if (template.includes("{branch}")) {
    return template.replace("{branch}", pascalName(branchName));
  }
  const rand = Array.from({ length: 5 }, () =>
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"[
      Math.floor(Math.random() * 56)
    ]
  ).join("");
  return `${pascalName(branchName)}-${rand}-26`;
}

const readStore = cache(async function readStore(): Promise<Store> {
  const { data } = await db().from("app_settings").select("value").eq("key", KEY).maybeSingle();
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Store;
  } catch {
    return {};
  }
});

async function writeStore(s: Store): Promise<void> {
  const { error } = await db()
    .from("app_settings")
    .upsert({ key: KEY, value: JSON.stringify(s), updated_at: new Date().toISOString() });
  if (error) throw error;
}

export async function listBranchUsers(): Promise<BranchUser[]> {
  return Object.values(await readStore()).sort((a, b) =>
    a.branchCode.localeCompare(b.branchCode)
  );
}

/** Accepts the username or the branch code, so BR05 works as well as deerfields. */
export async function findBranchUser(supplied: string): Promise<BranchUser | null> {
  const needle = supplied.trim().toLowerCase();
  const users = Object.values(await readStore());
  return (
    users.find((u) => u.username === needle) ??
    users.find((u) => u.branchCode.toLowerCase() === needle) ??
    null
  );
}

export async function verifyBranchUser(
  supplied: string,
  password: string
): Promise<BranchUser | null> {
  const user = await findBranchUser(supplied);
  if (!user) return null;
  return verifyPassword(password, user.hash) ? user : null;
}

export function branchUserVersion(u: BranchUser): string {
  return passwordVersion(u.hash);
}

export type GeneratedLogin = {
  branchCode: string;
  branchName: string;
  username: string;
  password: string;
};

/**
 * Creates or resets logins. `only` limits it to one branch code; without it
 * every active branch is (re)generated. Existing branches keep their login
 * unless `reset` is set, so adding a branch does not change the others.
 */
export async function generateBranchLogins(
  opts: { only?: string; reset?: boolean } = {}
): Promise<GeneratedLogin[]> {
  const branches = (await getBranches()).filter((b) => b.is_active);
  const store = await readStore();
  const made: GeneratedLogin[] = [];

  for (const b of branches) {
    if (opts.only && b.code !== opts.only) continue;
    if (store[b.code] && !opts.reset && !opts.only) continue;

    // The call centre branch's login belongs to its manager, and must not
    // collide with the "callcenter" login the agents already use.
    const loginName = isCallCentreBranch(b.code) ? "Call Center Manager" : b.name_en;
    const password = generatePassword(loginName);
    store[b.code] = {
      username: usernameForBranch(loginName),
      hash: hashPassword(password),
      branchId: b.id,
      branchCode: b.code,
      branchName: b.name_en,
      updatedAt: new Date().toISOString(),
    };
    made.push({
      branchCode: b.code,
      branchName: b.name_en,
      username: store[b.code].username,
      password,
    });
  }

  await writeStore(store);
  return made;
}

export async function removeBranchUser(branchCode: string): Promise<void> {
  const store = await readStore();
  delete store[branchCode];
  await writeStore(store);
}

// ----------------------------------------------------------- call centre

/**
 * The call centre is one team rather than a branch, so it gets its own login:
 * it can raise a complaint against any branch, and sees the cases it raised.
 */
const CC_KEY = "callcenter_user";

export type StaffUser = { username: string; hash: string; updatedAt: string };

export const getCallCentreUser = cache(async function getCallCentreUser(): Promise<StaffUser | null> {
  const { data } = await db().from("app_settings").select("value").eq("key", CC_KEY).maybeSingle();
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StaffUser;
  } catch {
    return null;
  }
});

export async function verifyCallCentreUser(
  supplied: string,
  password: string
): Promise<StaffUser | null> {
  const u = await getCallCentreUser();
  if (!u || supplied.trim().toLowerCase() !== u.username) return null;
  return verifyPassword(password, u.hash) ? u : null;
}

export function staffUserVersion(u: StaffUser): string {
  return passwordVersion(u.hash);
}

/** Returns the plaintext once, for the administrator to hand over. */
export async function generateCallCentreLogin(): Promise<{ username: string; password: string }> {
  const username = "callcenter";
  const template = process.env.BRANCH_PASS_TEMPLATE ?? "";
  const password = template.includes("{branch}")
    ? template.replace("{branch}", "CallCenter")
    : generatePassword("CallCenter");

  const rec: StaffUser = {
    username,
    hash: hashPassword(password),
    updatedAt: new Date().toISOString(),
  };
  await db()
    .from("app_settings")
    .upsert({ key: CC_KEY, value: JSON.stringify(rec), updated_at: rec.updatedAt });

  return { username, password };
}

// ------------------------------------------------- viewers and accountants

/**
 * Named logins the admin creates and removes in Settings, any number of each.
 * A viewer sees everything the administrator sees and can change nothing; an
 * accountant sees only approved refunds and marks them paid. Only hashes are
 * stored.
 */
export type StaffKind = "viewer" | "accountant";

const STAFF_KEYS: Record<StaffKind, string> = {
  viewer: "viewer_users",
  accountant: "accountant_users",
};

type StaffStore = Record<string, StaffUser>;

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

const readStaff = cache(async function readStaff(kind: StaffKind): Promise<StaffStore> {
  const { data } = await db()
    .from("app_settings").select("value").eq("key", STAFF_KEYS[kind]).maybeSingle();
  const raw = (data as { value: string } | null)?.value;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as StaffStore;
  } catch {
    return {};
  }
});

async function writeStaff(kind: StaffKind, s: StaffStore): Promise<void> {
  const { error } = await db()
    .from("app_settings")
    .upsert({ key: STAFF_KEYS[kind], value: JSON.stringify(s), updated_at: new Date().toISOString() });
  if (error) throw error;
}

export async function listStaffUsers(kind: StaffKind): Promise<{ username: string; updatedAt: string }[]> {
  return Object.values(await readStaff(kind))
    .map(({ username, updatedAt }) => ({ username, updatedAt }))
    .sort((a, b) => a.username.localeCompare(b.username));
}

export async function findStaffUser(kind: StaffKind, username: string): Promise<StaffUser | null> {
  return (await readStaff(kind))[username.trim().toLowerCase()] ?? null;
}

export async function verifyStaffUser(
  kind: StaffKind, supplied: string, password: string
): Promise<StaffUser | null> {
  const u = await findStaffUser(kind, supplied);
  if (!u) return null;
  return verifyPassword(password, u.hash) ? u : null;
}

/** True when a username already belongs to any login of another kind. */
export async function usernameTakenElsewhere(kind: StaffKind, username: string): Promise<boolean> {
  const name = username.toLowerCase();
  const [branchUsers, cc, other] = await Promise.all([
    listBranchUsers(), getCallCentreUser(),
    findStaffUser(kind === "viewer" ? "accountant" : "viewer", name),
  ]);
  return (
    branchUsers.some((u) => u.username === name || u.branchCode.toLowerCase() === name) ||
    cc?.username === name ||
    other !== null
  );
}

/** Creates the login, or resets its password when it already exists. */
export async function saveStaffUser(kind: StaffKind, username: string, password: string): Promise<void> {
  const store = await readStaff(kind);
  const name = username.toLowerCase();
  store[name] = { username: name, hash: hashPassword(password), updatedAt: new Date().toISOString() };
  await writeStaff(kind, store);
}

export async function removeStaffUser(kind: StaffKind, username: string): Promise<void> {
  const store = await readStaff(kind);
  delete store[username.toLowerCase()];
  await writeStaff(kind, store);
}
