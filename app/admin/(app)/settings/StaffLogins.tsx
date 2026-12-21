"use client";

import { useState, useTransition } from "react";
import { Spinner } from "@/components/Spinner";
import { formatLongDateTime } from "@/lib/time";
import { removeStaffLogin, saveStaffLogin } from "../actions";

type Existing = { username: string; updatedAt: string };

const TEXT = {
  viewer: {
    title: "View-only logins",
    noun: "view-only login",
    about:
      "For management. A viewer sees every branch, every case, the dashboard and the analysis page, and can export — but cannot change a status, add a note, raise a complaint, upload or delete anything, or open settings. Opening a case as a viewer does not mark it as opened.",
    none: "No view-only logins yet.",
    add: "Add a viewer, or enter an existing username to give it a new password.",
    example: "e.g. management",
  },
  accountant: {
    title: "Accountant logins",
    noun: "accountant login",
    about:
      "For the accountant. They see only the Refunds page — the patient's name and mobile, the amount, the branch and the reason — see whether the admin has approved it, and mark each approved refund as paid. They cannot open a case, read a complaint or change anything else.",
    none: "No accountant logins yet.",
    add: "Add an accountant, or enter an existing username to give it a new password.",
    example: "e.g. kate",
  },
} as const;

/**
 * Logins created by name: viewers and accountants. The admin picks the
 * password here; it is stored only as a hash.
 */
export default function StaffLogins({ kind, existing }: { kind: keyof typeof TEXT; existing: Existing[] }) {
  const T = TEXT[kind];
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [removing, setRemoving] = useState<string | null>(null);

  return (
    <section className="card p-5">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
        {T.title}
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600">
        {T.about}
      </p>

      {existing.length ? (
        <ul className="mt-4 divide-y divide-slate-200 text-sm">
          {existing.map((u) => (
            <li key={u.username} className="flex items-center justify-between gap-3 py-2.5">
              <div>
                <div className="tabular text-slate-800">{u.username}</div>
                <div className="text-xs text-slate-500">Password set {formatLongDateTime(u.updatedAt)}</div>
              </div>
              <button
                type="button"
                className="text-xs text-[rgb(var(--crit-fg))] hover:underline disabled:opacity-50"
                disabled={removing !== null}
                aria-busy={removing === u.username}
                onClick={() => {
                  if (!confirm(`Remove the ${T.noun} "${u.username}"? It is signed out at once.`)) return;
                  setError(null);
                  setDone(null);
                  setRemoving(u.username);
                  const fd = new FormData();
                  fd.set("username", u.username);
                  startTransition(async () => {
                    const res = await removeStaffLogin(kind, fd);
                    setRemoving(null);
                    if (!res.ok) setError(res.error);
                  });
                }}
              >
                {removing === u.username ? "Removing…" : "Remove"}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm italic text-slate-400">{T.none}</p>
      )}

      <form
        className="mt-5 space-y-3 border-t border-slate-200 pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          setDone(null);
          const form = e.currentTarget;
          const fd = new FormData(form);
          const name = String(fd.get("username") ?? "").trim().toLowerCase();
          const isReset = existing.some((u) => u.username === name);
          startTransition(async () => {
            const res = await saveStaffLogin(kind, fd);
            if (res.ok) {
              setDone(isReset ? `New password set for "${name}".` : `${T.noun[0].toUpperCase()}${T.noun.slice(1)} "${name}" created.`);
              form.reset();
            } else {
              setError(res.error);
            }
          });
        }}
      >
        <p className="text-sm text-slate-600">
          {T.add}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor={`${kind}-user`}>Username</label>
            <input
              id={`${kind}-user`} name="username" className="field" required autoComplete="off"
              autoCapitalize="none" spellCheck={false} placeholder={T.example}
              pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]{2,31}"
            />
          </div>
          <div>
            <label className="label" htmlFor={`${kind}-pass`}>Password</label>
            <input
              id={`${kind}-pass`} name="password" type="password" className="field" required
              minLength={10} autoComplete="new-password"
            />
          </div>
        </div>
        <p className="text-xs text-slate-500">At least 10 characters, with a letter and a number.</p>
        {error ? <p className="alert-error">{error}</p> : null}
        {done ? <p className="alert-ok">{done}</p> : null}
        <button className="btn btn-primary" disabled={pending} aria-busy={pending}>
          {pending && removing === null ? <Spinner /> : null}
          Save {T.noun}
        </button>
      </form>
    </section>
  );
}
