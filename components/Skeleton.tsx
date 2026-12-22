/**
 * Placeholders shaped like the page that is coming, so nothing jumps when it
 * arrives.
 */
export function Bone({ className = "" }: { className?: string }) {
  return <div className={`pulse-soft rounded bg-slate-200 ${className}`} />;
}

export function LoadingPage({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-6" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label}</span>
      <div className="space-y-3">
        <Bone className="h-9 w-56 rounded-lg" />
        <Bone className="h-4 w-72 max-w-full" />
      </div>
      {children}
    </div>
  );
}

/** The dashboard and the analysis page: a filter bar, a score, and tiles. */
export function ReportSkeleton({ label }: { label: string }) {
  return (
    <LoadingPage label={label}>
      <div className="card flex gap-3 p-4">
        <Bone className="h-9 w-56 rounded-full" />
        <Bone className="h-9 w-40 rounded-xl" />
      </div>
      <div className="card flex flex-wrap items-center gap-8 p-6">
        <div className="pulse-soft h-40 w-40 shrink-0 rounded-full border-[14px] border-slate-200" />
        <div className="min-w-[200px] flex-1 space-y-3">
          <Bone className="h-3 w-32" />
          <Bone className="h-7 w-44" />
          <Bone className="h-3 w-full" />
          <Bone className="h-3 w-4/5" />
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <div key={i} className="card space-y-3 p-5">
            <Bone className="h-3 w-24" />
            <Bone className="h-7 w-20" />
            <Bone className="h-3 w-full" />
          </div>
        ))}
      </div>
    </LoadingPage>
  );
}
