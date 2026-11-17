/** Swap the database name in a connection string (works for socket URLs like postgres://u@/db?host=/tmp/x). */
export function withDatabase(url: string, db: string): string {
  const q = url.indexOf("?");
  const head = q === -1 ? url : url.slice(0, q);
  const tail = q === -1 ? "" : url.slice(q);
  return head.replace(/\/[^/]*$/, `/${db}`) + tail;
}
