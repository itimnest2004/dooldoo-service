import { readFile } from 'node:fs/promises'
import { database } from './db.ts'
import { openDatabase, type Target } from './db-target.ts'

const target = process.argv[2] as Target
try {
  const pool = await openDatabase(target)
  try {
    const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
    await database(pool).transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [73241001])
      await client.query(sql)
    })
    console.log('อัปเดตสคีมาคอนโซลผู้ให้บริการแล้ว')
  } finally {
    await pool.end()
  }
} catch (err) {
  console.error('อัปเดตสคีมาไม่สำเร็จ', err instanceof Error && !('code' in err) ? err.message : '')
  process.exitCode = 1
}
