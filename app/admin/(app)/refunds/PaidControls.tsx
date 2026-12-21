"use client";

import { useState, useTransition } from "react";
import { markRefundPaid, markRefundUnpaid } from "../actions";

/** Two steps on purpose: one stray tap must not record a payment. */
export default function PaidControls({
  id, amount, label, patient, paid,
}: {
  id: string; amount: number; label: string; patient: string; paid: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!open) {
    return (
      <div className="mt-4">
        <button
          type="button"
          className={paid ? "text-xs text-slate-500 underline underline-offset-2 hover:text-slate-800" : "btn btn-primary"}
          onClick={() => { setError(null); setOpen(true); }}
        >
          {paid ? "Marked by mistake?" : "Mark as paid"}
        </button>
      </div>
    );
  }

  return (
    <form
      className="mt-4 space-y-3 rounded-xl border border-slate-300 bg-slate-200/60 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        const fd = new FormData(e.currentTarget);
        startTransition(async () => {
          const res = await (paid ? markRefundUnpaid : markRefundPaid)(fd);
          if (!res.ok) setError(res.error);
          else setOpen(false);
        });
      }}
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="amount" value={amount} />
      <p className="text-sm text-slate-800">
        {paid
          ? `Put ${label} for ${patient} back in the "To pay" list?`
          : `Confirm that ${label} has been sent to ${patient}.`}
      </p>
      <div>
        <label className="label" htmlFor={`d-${id}`}>{paid ? "Why" : "Payment reference — optional"}</label>
        <input
          id={`d-${id}`} name="detail" className="field py-2.5 text-sm" maxLength={120}
          autoComplete="off" required={paid}
          placeholder={paid ? "What went wrong" : "Transfer or receipt number"}
        />
      </div>
      {error ? <p role="alert" className="alert-error">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={pending} aria-busy={pending}>
          {pending ? "Saving…" : paid ? "Put back to not paid" : "Yes, it is paid"}
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}
