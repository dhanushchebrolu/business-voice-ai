import { readFileSync, writeFileSync } from "node:fs";

/**
 * Just enough of the Supabase client for the Sarvam sign-in store (sarvam-mcp.server.ts):
 * select / insert / update / upsert with eq, is, gt, maybeSingle and select-after-write.
 * Optionally saved to a JSON file after every write (the local live rehearsal).
 */
type Row = Record<string, unknown>;

export function sarvamStore(file?: string) {
  const tables: Record<string, Row[]> = file
    ? (JSON.parse(readFileSync(file, "utf8").toString() || "{}") as Record<string, Row[]>)
    : {};
  const save = () => {
    if (file) writeFileSync(file, JSON.stringify(tables, null, 2));
  };
  function from(table: string) {
    const rows = () => (tables[table] ??= []);
    const filters: ((r: Row) => boolean)[] = [];
    let op: "select" | "insert" | "update" | "upsert" = "select";
    let payload: Row = {};
    let single = false;
    const run = () => {
      if (op === "insert") {
        if (rows().some((r) => r["state_hash"] && r["state_hash"] === payload["state_hash"]))
          return { data: null, error: { code: "23505", message: "duplicate" } };
        rows().push({ ...payload });
        save();
        return { data: [payload], error: null };
      }
      if (op === "upsert") {
        const i = rows().findIndex((r) => r["id"] === payload["id"]);
        if (i >= 0) rows()[i] = { ...rows()[i], ...payload };
        else rows().push({ ...payload });
        save();
        return { data: [payload], error: null };
      }
      const hit = rows().filter((r) => filters.every((f) => f(r)));
      if (op === "update") {
        for (const r of hit) Object.assign(r, payload);
        save();
      }
      const data = hit.map((r) => ({ ...r }));
      return { data: single ? (data[0] ?? null) : data, error: null };
    };
    const q = {
      select: () => q,
      insert: (p: Row) => ((op = "insert"), (payload = p), q),
      update: (p: Row) => ((op = "update"), (payload = p), q),
      upsert: (p: Row) => ((op = "upsert"), (payload = p), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), q),
      maybeSingle: async () => ((single = true), run()),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(res, rej),
    };
    return q;
  }
  return { client: { from } as never, tables };
}
