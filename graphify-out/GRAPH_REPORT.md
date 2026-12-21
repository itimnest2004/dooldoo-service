# Graph Report - dooldoo-service  (2026-12-21)

## Corpus Check
- 19 files · ~6,144 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 3 file(s) not represented in the graph (top: (none) 2, .css 1)

## Summary
- 159 nodes · 305 edges · 14 communities (11 shown, 3 thin omitted)
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS · INFERRED: 1 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `fa12c3c9`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- package.json
- main.tsx
- service.test.ts
- server.ts
- entitlements.ts
- compilerOptions
- auth.ts
- scripts
- Dooldoo Service — กติกาสำหรับ Claude และ agent ทุกตัว
- Dooldoo Service
- ดัชนีเอกสาร dooldoo-service
- graphify
- requiredText

## God Nodes (most connected - your core abstractions)
1. `createService()` - 25 edges
2. `HttpError` - 20 edges
3. `compilerOptions` - 11 edges
4. `changeEntitlement()` - 10 edges
5. `decideRequest()` - 10 edges
6. `uuid()` - 9 edges
7. `scripts` - 8 edges
8. `requiredText()` - 8 edges
9. `Console()` - 8 edges
10. `audit()` - 7 edges

## Surprising Connections (you probably didn't know these)
- `createService()` --calls--> `equalSecret()`  [EXTRACTED]
  src/server.ts → src/auth.ts
- `credentials()` --calls--> `HttpError`  [EXTRACTED]
  src/auth.ts → src/input.ts
- `createService()` --calls--> `credentials()`  [EXTRACTED]
  src/server.ts → src/auth.ts
- `hashPassword()` --calls--> `HttpError`  [EXTRACTED]
  src/auth.ts → src/input.ts
- `createService()` --calls--> `hashPassword()`  [EXTRACTED]
  src/server.ts → src/auth.ts

## Import Cycles
- None detected.

## Communities (14 total, 3 thin omitted)

### Community 0 - "package.json"
Cohesion: 0.10
Nodes (26): dependencies, pg@^8.16.3, devDependencies, react@^19.3.1, react-dom@^19.3.1, @types/node@^26.6.6, @types/pg@^8.23.1, @types/react@^19.3.0 (+18 more)

### Community 1 - "main.tsx"
Cohesion: 0.12
Nodes (22): AccessRequest, Company, ModuleCode, moduleCodes, modules, api(), ApiError, App() (+14 more)

### Community 2 - "service.test.ts"
Cohesion: 0.14
Nodes (10): Database, database(), Queryable, identity(), openDatabase(), resolveDatabaseUrl(), Target, target (+2 more)

### Community 3 - "server.ts"
Cohesion: 0.29
Nodes (12): getSession(), loginLimiter(), dashboard(), HttpError, createService(), dist, Options, publicStaff() (+4 more)

### Community 4 - "entitlements.ts"
Cohesion: 0.36
Nodes (11): audit(), Action, changeEntitlement(), decideRequest(), grant(), History, history(), lockCompany() (+3 more)

### Community 5 - "compilerOptions"
Cohesion: 0.15
Nodes (12): compilerOptions, allowImportingTsExtensions, erasableSyntaxOnly, jsx, lib, module, noEmit, skipLibCheck (+4 more)

### Community 6 - "auth.ts"
Cohesion: 0.23
Nodes (10): cookieName, createSession(), derive, equalSecret(), hashPassword(), readSessionToken(), sessionCookie(), Staff (+2 more)

### Community 7 - "scripts"
Cohesion: 0.25
Nodes (8): scripts, build, migrate, migrate:test, start, start:test, test, typecheck

### Community 8 - "Dooldoo Service — กติกาสำหรับ Claude และ agent ทุกตัว"
Cohesion: 0.33
Nodes (5): Branch, Dooldoo Service — กติกาสำหรับ Claude และ agent ทุกตัว, กติกา, คำสั่ง, เริ่มงานทุกครั้ง

### Community 9 - "Dooldoo Service"
Cohesion: 0.33
Nodes (5): Dooldoo Service, จัดการสิทธิ์บริษัท, ตั้งค่าบัญชีเจ้าของ, เปิดบนฐานทดสอบ, เปิดบนเซิร์ฟเวอร์

### Community 12 - "requiredText"
Cohesion: 1.00
Nodes (3): addStaff(), credentials(), requiredText()

## Knowledge Gaps
- **1 isolated node(s):** `graphify-mcp`
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 60 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **3 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `pg` connect `package.json` to `service.test.ts`?**
  _High betweenness centrality (0.119) - this node is a cross-community bridge._
- **What connects `graphify-mcp` to the rest of the system?**
  _1 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `package.json` be split into smaller, more focused modules?**
  _Cohesion score 0.09971509971509972 - nodes in this community are weakly interconnected._
- **Why does `scripts` connect `scripts` to `package.json`?**
  _High betweenness centrality (0.069) - this node is a cross-community bridge._
- **Should `main.tsx` be split into smaller, more focused modules?**
  _Cohesion score 0.12 - nodes in this community are weakly interconnected._
- **Why does `react` connect `package.json` to `main.tsx`?**
  _High betweenness centrality (0.063) - this node is a cross-community bridge._
- **Should `service.test.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.14492753623188406 - nodes in this community are weakly interconnected._