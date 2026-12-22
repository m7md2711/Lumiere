/**
 * Supabase answers with at most 1,000 rows whatever limit is asked for, and
 * says nothing about the rest. Anything that adds up a whole table has to page
 * through it, or its totals quietly stop growing.
 *
 * `page` must build a fresh query each time, ask for `{ count: "exact" }`, and
 * order by something unique. The first page says how many rows there are; the
 * others are then fetched together.
 */
const PAGE = 1000;

type Page = { data: unknown; error: { message: string } | null; count: number | null };

export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<Page>,
  limit = Infinity
): Promise<T[]> {
  const first = await page(0, Math.min(PAGE, limit) - 1);
  if (first.error) throw first.error;
  const rows = (first.data ?? []) as T[];
  const total = Math.min(first.count ?? rows.length, limit);
  if (rows.length === 0 || rows.length >= total) return rows;

  // The step is what the server actually gave, in case its cap is lower.
  const step = rows.length;
  const starts: number[] = [];
  for (let from = step; from < total; from += step) starts.push(from);
  const rest = await Promise.all(starts.map((from) => page(from, Math.min(from + step, total) - 1)));
  for (const r of rest) {
    if (r.error) throw r.error;
    rows.push(...((r.data ?? []) as T[]));
  }
  return rows;
}

/** Splits a long id list so no web address gets too long, and asks for every part at once. */
export async function inChunks<I, T>(ids: I[], size: number, get: (part: I[]) => Promise<T[]>): Promise<T[]> {
  const parts: I[][] = [];
  for (let i = 0; i < ids.length; i += size) parts.push(ids.slice(i, i + size));
  return (await Promise.all(parts.map(get))).flat();
}

/** Rows of app_settings for a list of keys. */
export type SettingRow = { key: string; value: string };
