import { generateKeyPairSync, sign, randomBytes, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// สร้างใบรับรองทดสอบ (ECDSA P-256) ตอนรันเทสต์เท่านั้น เขียนลงโฟลเดอร์ชั่วคราวและลบหลังจบ ห้าม commit key/cert

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts)
  const length = body.length < 128 ? Buffer.from([body.length])
    : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 255])
  return Buffer.concat([Buffer.from([tag]), length, body])
}
const seq = (...p: Buffer[]) => der(0x30, ...p)
const set = (...p: Buffer[]) => der(0x31, ...p)
const oid = (value: string) => {
  const arcs = value.split('.').map(Number)
  const bytes = [arcs[0] * 40 + arcs[1]]
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 127]
    for (let rest = arc >> 7; rest; rest >>= 7) chunk.unshift((rest & 127) | 128)
    bytes.push(...chunk)
  }
  return der(0x06, Buffer.from(bytes))
}
const utf8 = (text: string) => der(0x0c, Buffer.from(text))
const utcTime = (date: Date) => der(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'))
const bool = (value: boolean) => der(0x01, Buffer.from([value ? 255 : 0]))
const octets = (value: Buffer) => der(0x04, value)
const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value))
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))))
const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'))

function pem(label: string, data: Buffer) {
  return `-----BEGIN ${label}-----\n${data.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`
}

export type Identity = { cert: string, key: string, privateKey: KeyObject }

// SVC-OPS-1229 แพ็ก 3 days = อายุใบ (ค่าเดิม 1 วัน) ใช้สร้างใบอายุสั้นทดสอบการเตือน
function issue(subject: string, issuer: { name: string, key: KeyObject }, ca: boolean, now = new Date(), days = 1): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const extensions = [
    extension('2.5.29.19', true, seq(...(ca ? [bool(true)] : []))),
    extension('2.5.29.15', true, ca ? Buffer.from([0x03, 0x02, 0x01, 0x06]) : Buffer.from([0x03, 0x02, 0x07, 0x80])),
    ...(ca ? [] : [
      extension('2.5.29.17', false, seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))),
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2'))),
    ]),
  ]
  const serial = Buffer.concat([Buffer.from([0x01]), randomBytes(8)])
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), ecdsaSha256, name(issuer.name),
    seq(utcTime(new Date(now.getTime() - 3_600_000)), utcTime(new Date(now.getTime() + days * 86_400_000))),
    name(subject), publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(...extensions)),
  )
  const signature = sign('sha256', tbs, { key: issuer.key, dsaEncoding: 'der' })
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return { cert: pem('CERTIFICATE', cert), key: pem('PRIVATE KEY', privateKey.export({ type: 'pkcs8', format: 'der' })), privateKey }
}

// CA เซ็นตัวเองด้วยคู่กุญแจใหม่
function selfSigned(cn: string): Identity & { name: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(8)])), ecdsaSha256, name(cn),
    seq(utcTime(new Date(Date.now() - 3_600_000)), utcTime(new Date(Date.now() + 86_400_000))),
    name(cn), publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(
      extension('2.5.29.19', true, seq(bool(true))),
      extension('2.5.29.15', true, Buffer.from([0x03, 0x02, 0x01, 0x06])),
    )),
  )
  const signature = sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' })
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return { cert: pem('CERTIFICATE', cert), key: pem('PRIVATE KEY', privateKey.export({ type: 'pkcs8', format: 'der' })), privateKey, name: cn }
}

export function testPki() {
  const dir = mkdtempSync(join(tmpdir(), 'dooldoo-svc-pki-'))
  const ca = selfSigned('Test Core CA')
  const otherCa = selfSigned('Untrusted CA')
  const server = issue('core-stub', { name: ca.name, key: ca.privateKey }, false)
  const client = issue('dooldoo-service', { name: ca.name, key: ca.privateKey }, false)
  const stranger = issue('dooldoo-service', { name: otherCa.name, key: otherCa.privateKey }, false)
  const write = (file: string, text: string) => {
    const path = join(dir, file)
    writeFileSync(path, text, { mode: 0o600 })
    return path
  }
  return {
    ca: ca.cert, server, client, stranger,
    paths: { ca: write('ca.pem', ca.cert), cert: write('client.pem', client.cert), key: write('client.key', client.key) },
    strangerPaths: { ca: write('ca.pem', ca.cert), cert: write('stranger.pem', stranger.cert), key: write('stranger.key', stranger.key) },
    write,
    // SVC-OPS-1229 แพ็ก 3 ใบ client จาก CA เดียวกัน อายุตามวันที่กำหนด
    clientFor: (days: number) => {
      const id = issue('dooldoo-service', { name: ca.name, key: ca.privateKey }, false, new Date(), days)
      return { ca: join(dir, 'ca.pem'), cert: write(`client-${days}d.pem`, id.cert), key: write(`client-${days}d.key`, id.key) }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
