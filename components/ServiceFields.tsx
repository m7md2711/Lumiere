/**
 * Employee and service, asked when a case is about a service or is filed under
 * "Other". Always optional. Uncontrolled, so it drops into any form that reads
 * its fields with FormData.
 */
export function ServiceFields({
  values, withMachine = false, idPrefix = "",
}: {
  values?: { employee: string; service: string; device: string } | null;
  /** The machine is only asked about after a service. */
  withMachine?: boolean;
  idPrefix?: string;
}) {
  const fields = [
    { name: "employee", label: "Employee name", hint: "Who was involved", value: values?.employee },
    { name: "service", label: "Service", hint: "For example laser, facial, filler", value: values?.service },
    ...(withMachine
      ? [{ name: "device", label: "Machine or device", hint: "Which machine was used", value: values?.device }]
      : []),
  ];
  return (
    <div className="rounded-xl border border-slate-300 bg-slate-200/60 p-3">
      <div className="mb-2 text-xs uppercase tracking-label text-slate-500">
        Who and what was involved — optional
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.name}>
            <label className="label" htmlFor={idPrefix + f.name}>{f.label}</label>
            <input
              id={idPrefix + f.name} name={f.name} className="field py-2.5 text-sm"
              defaultValue={f.value ?? ""} autoComplete="off" maxLength={120}
              placeholder={f.hint}
            />
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs text-slate-500">Leave blank if you are not sure.</p>
    </div>
  );
}
