// Tiny in-memory stand-in for the Supabase query builder, shared by the
// social channel tests. Supports only what src/lib/social uses.
/* eslint-disable @typescript-eslint/no-explicit-any */

type Row = Record<string, any>
type Filter = (r: Row) => boolean

export interface FakeDb {
  tables: Record<string, Row[]>
  rpcCalls: { name: string; args: any }[]
  from(table: string): any
  rpc(name: string, args: any): Promise<{ data: null; error: null }>
  storage: any
}

let seq = 0

export function createFakeDb(
  seed: Record<string, Row[]> = {},
  unique: Record<string, string[][]> = {},
): FakeDb {
  const tables: Record<string, Row[]> = {}
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }))
  const db: FakeDb = {
    tables,
    rpcCalls: [],
    rpc: async (name, args) => {
      db.rpcCalls.push({ name, args })
      return { data: null, error: null }
    },
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    from(table: string) {
      tables[table] ??= []
      return new Query(tables, table, unique[table] ?? [])
    },
  }
  return db
}

class Query {
  private filters: Filter[] = []
  private op: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select'
  private payload: any
  private opts: any
  private max: number | null = null
  constructor(
    private tables: Record<string, Row[]>,
    private table: string,
    private unique: string[][],
  ) {}
  select() {
    return this
  }
  eq(c: string, v: unknown) {
    this.filters.push((r) => r[c] === v)
    return this
  }
  in(c: string, vs: unknown[]) {
    this.filters.push((r) => vs.includes(r[c]))
    return this
  }
  lte(c: string, v: string) {
    this.filters.push((r) => String(r[c]) <= v)
    return this
  }
  is(c: string, v: unknown) {
    this.filters.push((r) => (r[c] ?? null) === v)
    return this
  }
  not(c: string, _op: string, v: unknown) {
    this.filters.push((r) => (r[c] ?? null) !== v)
    return this
  }
  order() {
    return this
  }
  limit(n: number) {
    this.max = n
    return this
  }
  insert(rows: Row | Row[]) {
    this.op = 'insert'
    this.payload = rows
    return this
  }
  upsert(rows: Row | Row[], opts?: any) {
    this.op = 'upsert'
    this.payload = rows
    this.opts = opts
    return this
  }
  update(patch: Row) {
    this.op = 'update'
    this.payload = patch
    return this
  }
  delete() {
    this.op = 'delete'
    return this
  }
  private violates(row: Row): boolean {
    const t = this.tables[this.table]
    return this.unique.some((cols) =>
      t.some((r) => cols.every((c) => r[c] != null && r[c] === row[c])),
    )
  }
  private run(): { data: any; error: any } {
    const t = this.tables[this.table]
    const match = (r: Row) => this.filters.every((f) => f(r))
    switch (this.op) {
      case 'select': {
        let rows = t.filter(match)
        if (this.max != null) rows = rows.slice(0, this.max)
        return { data: rows, error: null }
      }
      case 'insert': {
        const rows = (Array.isArray(this.payload) ? this.payload : [this.payload]).map((r) => ({
          id: `id-${++seq}`,
          created_at: new Date().toISOString(),
          ...r,
        }))
        for (const r of rows) {
          if (this.violates(r)) return { data: null, error: { code: '23505', message: 'duplicate' } }
        }
        t.push(...rows)
        return { data: rows, error: null }
      }
      case 'upsert': {
        const cols: string[] = (this.opts?.onConflict ?? '').split(',').filter(Boolean)
        const out: Row[] = []
        for (const raw of Array.isArray(this.payload) ? this.payload : [this.payload]) {
          const existing = t.find((r) => cols.length > 0 && cols.every((c) => r[c] === raw[c]))
          if (existing) {
            if (!this.opts?.ignoreDuplicates) {
              Object.assign(existing, raw)
              out.push(existing)
            }
            continue
          }
          const row = { id: `id-${++seq}`, ...raw }
          t.push(row)
          out.push(row)
        }
        return { data: out, error: null }
      }
      case 'update': {
        const rows = t.filter(match)
        rows.forEach((r) => Object.assign(r, this.payload))
        return { data: rows, error: null }
      }
      case 'delete': {
        const keep = t.filter((r) => !match(r))
        const removed = t.length - keep.length
        this.tables[this.table] = keep
        return { data: removed, error: null }
      }
    }
  }
  async maybeSingle() {
    const { data, error } = this.run()
    if (error) return { data: null, error }
    const rows = Array.isArray(data) ? data : [data]
    return { data: rows[0] ?? null, error: null }
  }
  async single() {
    const { data, error } = this.run()
    if (error) return { data: null, error }
    const rows = Array.isArray(data) ? data : [data]
    return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } }
  }
  then(resolve: (v: any) => any, reject?: (e: any) => any) {
    try {
      return Promise.resolve(this.run()).then(resolve, reject)
    } catch (e) {
      return Promise.reject(e).then(resolve, reject)
    }
  }
}
