import type { Pool, PoolClient } from 'pg'

export type Queryable = Pick<PoolClient, 'query'>
export type Database = Queryable & {
  transaction<T>(work: (client: Queryable) => Promise<T>): Promise<T>
}

export function database(pool: Pool): Database {
  return {
    query: pool.query.bind(pool),
    async transaction(work) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await work(client)
        await client.query('COMMIT')
        return result
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      } finally {
        client.release()
      }
    },
  }
}
