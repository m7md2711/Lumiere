"use client";

import { useState, useTransition } from "react";
import {
  approveRefund, declineRefund, markRefundPaid, markRefundUnpaid, type ActionResult,
} from "../actions";

type Kind = "approve" | "decline" | "pay" | "undo";

const KINDS: Record<Kind, {
  open: string;
  main: boolean;
  ask: (amount: string, patient: string) => string;
  field: { label: string; hint: string; required: boolean } | null;
  confirm: string;
  action: (fd: FormData) => Promise<ActionResult>;
}> = {
  approve: {
    open: "Approve", main: true,
    ask: (a, p) => `Approve ${a} for ${p}? It goes to the accountant to be paid.`,
    field: null, confirm: "Yes, approve", action: approveRefund,
  },
  decline: {
    open: "Decline", main: false,
    ask: (a, p) => `Decline ${a} for ${p}? The accountant will not pay it.`,
    field: { label: "Why", hint: "The branch will see this", required: true },
    confirm: "Decline refund", action: declineRefund,
  },
  pay: {
    open: "Mark as paid", main: true,
    ask: (a, p) => `Confirm that ${a} has been sent to ${p}.`,
    field: { label: "Payment reference — optional", hint: "Transfer or receipt number", required: false },
    confirm: "Yes, it is paid", action: markRefundPaid,
  },
  undo: {
    open: "Marked by mistake?", main: false,
    ask: (a, p) => `Put ${a} for ${p} back in the "To pay" list?`,
    field: { label: "Why", hint: "What went wrong", required: true },
    confirm: "Put back to not paid", action: markRefundUnpaid,
  },
};

/** Two steps on purpose: one stray tap must not approve or record a payment. */
export default function RefundButtons({
  id, amount, label, patient, reason, kinds,
}: {
  id: string; amount: number; label: string; patient: string; reason: string; kinds: Kind[];
}) {
  const [kind, setKind] = useState<Kind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!kind) {
    return (
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {kinds.map((k) => (
          <button
            key={k} type="button"
            className={
              k === "undo" ? "text-xs text-slate-500 underline underline-offset-2 hover:text-slate-800"
              : KINDS[k].main ? "btn btn-primary" : "btn btn-ghost"
            }
            onClick={() => { setError(null); setKind(k); }}
          >
            {KINDS[k].open}
          </button>
        ))}
      </div>
    );
  }

  const K = KINDS[kind];
  return (
    <form
      className="mt-4 space-y-3 rounded-xl border border-slate-300 bg-slate-200/60 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        const fd = new FormData(e.currentTarget);
        startTransition(async () => {
          const res = await K.action(fd);
          if (!res.ok) setError(res.error);
          else setKind(null);
        });
      }}
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="amount" value={amount} />
      <input type="hidden" name="reason" value={reason} />
      <p className="text-sm text-slate-800">{K.ask(label, patient)}</p>
      {K.field ? (
        <div>
          <label className="label" htmlFor={`d-${id}`}>{K.field.label}</label>
          <input
            id={`d-${id}`} name="detail" className="field py-2.5 text-sm" maxLength={200}
            autoComplete="off" required={K.field.required} placeholder={K.field.hint}
          />
        </div>
      ) : null}
      {error ? <p role="alert" className="alert-error">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={pending} aria-busy={pending}>
          {pending ? "Saving…" : K.confirm}
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => setKind(null)}>Cancel</button>
      </div>
    </form>
  );
}
