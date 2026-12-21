"use client";

import { useState, useTransition } from "react";
import { editCaseDetails } from "../../actions";

/** Admin only: corrects the patient's name, or moves the case to the right branch. */
export default function EditCase({
  id, name, branchId, branchName, branches, closed,
}: {
  id: string; name: string; branchId: string; branchName: string;
  branches: { id: string; name: string }[]; closed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState(branchId);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const moving = target !== branchId;

  if (!open) {
    return (
      <button
        type="button" className="btn btn-ghost mt-5"
        onClick={() => { setTarget(branchId); setError(null); setOpen(true); }}
      >
        Edit name or branch
      </button>
    );
  }

  return (
    <form
      className="mt-5 space-y-3 border-t border-slate-200 pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        const fd = new FormData(e.currentTarget);
        startTransition(async () => {
          const res = await editCaseDetails(fd);
          if (res.ok) setOpen(false);
          else setError(res.error);
        });
      }}
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="from_branch" value={branchId} />
      <input type="hidden" name="from_name" value={name} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="edit-name">Patient name</label>
          <input
            id="edit-name" name="patient_name" className="field" dir="auto" required
            maxLength={120} autoComplete="off" defaultValue={name}
          />
        </div>
        <div>
          <label className="label" htmlFor="edit-branch">Branch</label>
          <select
            id="edit-branch" name="branch_id" className="field" value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {/* A switched-off branch cannot be chosen, but may be where the case is. */}
            {branches.some((b) => b.id === branchId) ? null : <option value={branchId}>{branchName}</option>}
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
      </div>
      {moving ? (
        <p className="alert-warn">
          {branchName} will no longer see this case.{" "}
          {closed ? "It stays closed." : "The new branch sees it straight away and is emailed, if it has an email set."}{" "}
          The case number stays the same.
        </p>
      ) : null}
      {error ? <p role="alert" className="alert-error">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={pending} aria-busy={pending}>
          {pending ? "Saving…" : moving ? "Save and move case" : "Save"}
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}
