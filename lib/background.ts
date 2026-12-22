import { waitUntil } from "@vercel/functions";

/**
 * Work the visitor should not wait for, such as sending an email. Vercel may
 * freeze a function the moment it has answered, which would leave an email
 * half sent; this tells it to stay awake until the work is done. Failures are
 * logged, never thrown.
 */
export function inBackground(work: Promise<unknown>): void {
  waitUntil(work.catch((e) => console.error("background work failed", e)));
}
