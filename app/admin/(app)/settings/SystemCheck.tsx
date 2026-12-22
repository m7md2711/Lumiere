import { db } from "@/lib/supabase";
import { getSmtp } from "@/lib/settings";

/** Where Vercel runs the site, in words. */
const PLACES: Record<string, string> = {
  bom1: "Mumbai", dxb1: "Dubai", fra1: "Frankfurt", iad1: "Washington", sin1: "Singapore", lhr1: "London",
};

async function timeDatabase(): Promise<number | null> {
  // The first call may include opening the connection, so the best of three
  // is the figure that says how far away the database is.
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    const { error } = await db().from("branches").select("id").limit(1);
    if (error) return null;
    times.push(performance.now() - t);
  }
  return Math.max(1, Math.round(Math.min(...times)));
}

export default async function SystemCheck() {
  const [ms, smtp] = await Promise.all([timeDatabase().catch(() => null), getSmtp()]);
  const region = process.env.VERCEL_REGION ?? "";
  const mailReady = smtp.enabled && Boolean(smtp.host && smtp.fromEmail);

  const items = [
    {
      label: "Database",
      tone: ms === null ? "t-crit" : ms < 100 ? "t-ok" : ms < 300 ? "t-warn" : "t-crit",
      state: ms === null ? "Not answering" : ms < 100 ? "Fast" : ms < 300 ? "Slower than usual" : "Slow",
      detail: ms === null ? "Check the project in Supabase" : `Answers in ${ms} ms`,
    },
    {
      label: "Website server",
      tone: "t-ok",
      state: "Running",
      detail: region ? PLACES[region] ?? region : "On this computer",
    },
    {
      label: "Email",
      tone: mailReady ? "t-ok" : "t-warn",
      state: mailReady ? "Set up" : smtp.enabled ? "Not finished" : "Switched off",
      detail: mailReady ? "Send a test below to be sure" : "See the email settings below",
    },
  ];

  return (
    <section className="card p-5">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Connections</h2>
      <dl className="mt-3 grid gap-4 text-sm sm:grid-cols-3">
        {items.map((i) => (
          <div key={i.label}>
            <dt className="text-xs text-slate-500">{i.label}</dt>
            <dd className="mt-1.5">
              <span className={`pill pill-dot ${i.tone}`}>{i.state}</span>
              <span className="mt-1.5 block text-xs text-slate-600">{i.detail}</span>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
