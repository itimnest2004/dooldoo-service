import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// SVC-PROXY-IP กติกาเดียวกับ src/request-ip.ts ของ Core: เชื่อ X-Real-IP เฉพาะเมื่อเปิดตั้งค่าและ peer เป็น proxy บน loopback
export function clientIp(req: Pick<IncomingMessage, 'headers'> & { socket: { remoteAddress?: string } }, trustLocalProxy: boolean): string {
  const peer = req.socket.remoteAddress?.split('%', 1)[0] ?? 'unknown'
  if (!trustLocalProxy || !loopback.has(peer)) return peer
  const address = req.headers['x-real-ip']
  return typeof address === 'string' && isIP(address) && !address.includes('%') ? address : peer
}
