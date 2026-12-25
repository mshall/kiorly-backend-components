/** The smallest SQL surface the store needs, so the same code runs on a plain `pg` Pool (tests, tools) and on the host's Prisma client (runtime). Every statement is parameterised. */
export interface SqlTx { query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> }
export interface SqlDb extends SqlTx { transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> }

export interface PgPoolLike { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>; connect(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>; release(err?: unknown): void }> }
export function pgDb(pool: PgPoolLike): SqlDb {
  return {
    query: async <T>(sql: string, params: readonly unknown[] = []) => (await pool.query(sql, [...params])).rows as T[],
    transaction: async <T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn({ query: async <R>(sql: string, params: readonly unknown[] = []) => (await c.query(sql, [...params])).rows as R[] });
        await c.query('COMMIT');
        c.release();
        return out;
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch { /* the original error wins */ }
        c.release(e);
        throw e;
      }
    },
  };
}

export interface PrismaLike {
  $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T>;
  $transaction<T>(fn: (tx: { $queryRawUnsafe<R = unknown>(sql: string, ...values: unknown[]): Promise<R> }) => Promise<T>): Promise<T>;
}
export function prismaDb(p: PrismaLike): SqlDb {
  return {
    query: async <T>(sql: string, params: readonly unknown[] = []) => (await p.$queryRawUnsafe<T[]>(sql, ...params)) ?? [],
    transaction: <T>(fn: (tx: SqlTx) => Promise<T>) => p.$transaction((t) => fn({ query: async <R>(sql: string, params: readonly unknown[] = []) => (await t.$queryRawUnsafe<R[]>(sql, ...params)) ?? [] })),
  };
}
