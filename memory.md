# OmeGo - Progress Memory & State Log

## Current Status
- **Current Phase:** Full-Stack Next.js 16 Unified Migration Complete (Project Renamed to OmeGo)
- **Active Step:** Entire application migrated from split React + Vite + standalone Node HTTP server to unified Next.js 16 full-stack architecture with App Router, React 19, and custom Node.js server integrating Socket.IO. Production build (`next build`) and test suite (124 tests in `node --test`) verified and passing with 0 audit vulnerabilities.
- **Next Step:** Ready for deployment or next phase development.

---

## Next.js 16 Unified Full-Stack Architecture
- **Single Process / Port:** Custom HTTP server (`server.js`) hosts both Next.js App Router and persistent Socket.IO on port 3000.
- **Client Components:** WebRTC peer connection management and Socket.IO real-time event wiring isolated cleanly in Client Components (`src/components/ShuupApp.jsx`, `src/lib/webrtc.js`) with SSR guards.
- **Server-Only Modules:** Matchmaker, compatibility resolution, ICE management, safety/rate-limiting, and storage queues isolated in independent modules under `src/server/`.
- **Healthcheck Route Handlers:** `app/health/route.js` and `app/api/health/route.js` provide fast JSON `{ status: "ok" }` responses.
- **Verification:** 124 passing tests covering matchmaking, WebRTC signaling, safety rate limiting, durability queues, PostgreSQL/SQLite adapters, Next.js server boot, and graceful shutdown.

---

## Phase 8a Baseline: Supabase Storage, Durable Report Spill, Canonical Constraints
- **Migration 001 & 002 Applied:**
  - Storage adapters for SQLite and PostgreSQL (Supabase) fully functional with non-blocking queues.
  - Removed dead `email` and `password_hash` columns from `accounts`.
  - Removed duplicate `idx_accounts_google_sub` index.
  - Standardized canonical report categories and 200-char note limits.
  - Durable spill-to-disk fallback for reports when Supabase is unreachable.
  - `schema_migrations` tracking enabled with RLS on all tables and 0 public policies.

---

## Supabase & Storage Layer Hardening (Phase 8 Pre-requisite)
- **Canonical Categories & Note Cap:**
  - Standardized strictly across frontend, backend safety, storage adapters, schema, and docs:
    1. `urgent_minor_safety`
    2. `urgent_violence_threat`
    3. `nudity_sexual_content`
    4. `harassment_hate`
    5. `spam_bot`
  - Note length capped at exactly 200 characters across all layers.
  - Allowed report statuses: `'pending'`, `'reviewed'`, `'dismissed'`.
  - Loud startup check (`validateStorageSchemaCompatibility`) ensures storage layer categories match safety definitions exactly.
- **Durability Spill-to-Disk Fallback:**
  - Reports queue spills overdue reports ($\ge 5$s or on DB write failure/shutdown) to append-only `backend/data/reports-pending.jsonl` (mode `0600`, parent dir `0700`).
  - Size cap refusal prevents unbounded disk consumption.
  - Automatic re-import and file deletion on recovery or restart once database reconnects.
  - Flush/spill on `SIGINT` / `SIGTERM` / close ensures zero reports dropped.
- **Schema Cleanup:**
  - Removed dead `email` and `password_hash` columns from `accounts`.
  - Removed redundant `idx_accounts_google_sub` index (unique constraint already indexes `google_sub_hash`).
  - Keyed `bans.identity_hash` on salted Google user ID hash (`google_sub_hash`), surviving account deletion so banned users cannot recreate clean accounts.
  - Added `schema_migrations` table for migration tracking.
- **Strict Architecture Boundaries:**
  - `matchmaker.js`, `signaling.js`, and `compatibility.js` have ZERO imports from the storage layer.
  - ONLY `server.js` calls storage methods via asynchronous, non-blocking queues.
- **Secrets & Credentials Safety:**
  - Error logs and verification scripts sanitized to redact database connection strings, passwords, hostnames, and project identifiers.

---

## Running Locally
To run the prototype locally, start both dev servers in separate terminal tabs:
1. **Backend:** `cd backend && npm run dev` (starts on port 4000).
2. **Frontend:** `cd frontend && npm run dev` (starts on port 3000).
- The browser UI shows `Server: Connected` (green) only when the backend server is active and the client has successfully connected. If the backend is stopped or unreachable, the UI indicates `Server: Disconnected` (red) and disables the Start button to prevent dead clicks.

---

## Safety & Security Layer
- **Handshake Authentication:** Server-side validation of client token; hashes client token with `HMAC-SHA256` keyed by `SERVER_SALT`. Checks against `BANNED_TOKENS`.
- **Connection & Resource Defense:**
  - IP concurrency cap: `MAX_SOCKETS_PER_ADDRESS` (default 5 concurrent connections per address).
  - Global server capacity: `MAX_CONNECTIONS` (default 500 connections); rejects excess connections with `SERVER_FULL`.
- **Memory Growth & Map Bounds:**
  - All in-memory maps in `safety.js` (`userBlocks`, `sessionReports`, `verifiedPairings`, `userReportTallies`, `cooldowns`) enforce hard bounds using oldest-entry LRU eviction (`setWithCap`).
  - `sweepExpired()` actively purges expired state (tallies, cooldowns, reports, pairings).
- **Anonymous Client Token:** Generated via `crypto.randomUUID()` in `localStorage`, hashed server-side with `HMAC-SHA256` keyed by `SERVER_SALT`. Zero logging of raw tokens or notes.
- **Startup Config Guard:** `validateStartupConfig()` checks `SERVER_SALT` ($\ge 32$) on startup, failing safely with a clear message (no secrets printed).
- **Multi-Tier Rate Limiting:** Token-bucket rate limits per event type: generous 30-capacity bucket (10/s refill) for `ice-candidate` bursts; strict buckets for `join-queue`, `offer`, `answer`, `leave-session`, `report-user`, and `block-user`. Global flood limiter drops excessive traffic and signals disconnect upon continuous flood.
- **Post-Call Grace Window:** Server retains last `sessionId` and partner's `hashedToken` in memory for 120s after call end to permit reporting or blocking a partner who left.
- **Block & Cooldown Abuse Controls:**
  - In-memory bidirectional block check evaluated in `isCompatible` in constant time without `await` (24h TTL, 100-entry LRU cap). Block ends active call immediately and returns both users to idle.
  - Automated 1h cooldown triggered when a token receives reports from $\ge 3$ distinct verified partner tokens. Rejects `join-queue` with informative status.
- **Reports File:** Appended to `backend/data/reports.jsonl` (mode `0600`, git-ignored, 10MB cap). Notes are stripped of control characters and capped at 200 characters. Urgent reports trigger a terminal alert without personal data.
- **Minimal Frontend:** Consent boxes preceding camera/mic access; Start button disabled until media is ready.
- **Test Suite:** 77 unit tests passing in `backend/test/` covering all Phase 7a requirements and lockout rotation defense.

---

## Phase 6a Complete & Phase 6b Deferred
- **ICE Configuration & Management (`ice.js`):** Server delivers `iceServers` (Google STUN default) and `iceTransportPolicy` (`"all"` default, `"relay"` configurable) inside `matched`. TURN credentials cached with 1-hr TTL, 3s timeout, and concurrent request deduplication.
- **Relay-Without-TURN Refusal:** If `ICE_TRANSPORT_POLICY="relay"` and no TURN servers are available, the server terminates pairing and emits a clear rejection without falling back to STUN.
- **Telemetry (`connection-stats`):** Clients classify candidate pairs as `"direct"`, `"relay"`, or `"unknown"`. Server strictly validates payload and rate-limits to once per session per socket without logging IP addresses or raw candidate strings.
- **Failure Handling:** Client automatically tears down call cleanly if `iceConnectionState === "failed"` or if disconnected for > 5s, resetting to `idle` with camera running and displaying `"Call disconnected due to network issues."`.
- **Verified Fixes:**
  - `leaveSession` / abort paths: recent partners are not recorded on aborts (relay refusal or partner leaving during ICE lookup), allowing immediate re-match.
  - Stale abort guard: `handleMatchedSession` checks `hasActiveSession(sessionId)` before dissolving, preventing eviction of re-queued users or new sessions.
- **Phase 6b Deferred:** No free no-card TURN option chosen; prototype remains on STUN-only baseline for now. Revisit only if real users cannot connect. The TURN fetch logic in `ice.js` is dormant.
- **Privacy Notice:** Direct mode exposes users' public IP addresses to connected peers via WebRTC candidate exchange; private testers must be informed.
- **Zero-Payment Constraint:** Never use any third-party service requiring a payment method or credit card on file.
- **Test Suite:** 41 unit tests passing in `backend/test/` covering connectivity, lifecycle, payload validation, and secret sanitization.

---

## Phase 5 Completed
- **Commit:** `Phase 5: next, recent-partner memory, opt-in broaden, ghost cleanup and tests`
- **Next / Skip Flow:** Next button in active call emits `leave-session` (`{}`), tears down WebRTC and remote video, and immediately dispatches `join-queue` with user's saved preferences from the client.
- **Recent-Partner Exclusion:** In-memory tracking of recent partner socket pairs with configurable limit (`RECENT_PARTNER_LIMIT=5`) and TTL (`RECENT_PARTNER_TTL_MS=120000`). Applied bidirectionally on session end (Next, leave, partner-left). Socket entry cleaned on disconnect and expired entries purged in ghost sweep. Reloading tab resets socket ID without storing personal data.
- **Broaden Prompt Banner:** After 30s queue wait, server emits `broaden-prompt`. Frontend displays opt-in banner ("No matches yet. Widen your search? You may be matched with people outside your selected preferences, if they're open to meeting you.") with "Widen search" and "Keep waiting". Opting in widens preferences for that single queue entry only while respecting mutual partner preferences.
- **Ghost Socket & Session Sweep:** Background timer sweeps every 30s (`unref()`) to purge disconnected queue sockets, dissolve orphaned sessions, and notify surviving peers.
- **Heartbeat & Ping:** Socket.IO ping interval (15s) and timeout (10s) configured via `config.js`.
- **Late-Reply & Stale-Event Guards:** `uiStateRef` and `isSubmittingRef` ensure stale queue-status or late broaden-prompts are safely ignored.
- **Test Suite:** 29 backend unit tests passing in ~165ms covering lifecycle, compatibility, and matchmaking.

---

## Notes for Phase 6
- **Next Step:** Phase 6 plan approval before code implementation.
- **Split-Screen Layout:** Full-height responsive video view (local preview + remote video) with clean overlay controls.
- **Accessibility & Contrast:** High contrast buttons, labels, and status badges adhering to PRD requirements.

---

## Phase 4 Completed
- **Commit:** `Phase 4: preference-aware matching, validation, connection-state UI and tests`
- **Pure Compatibility (`compatibility.js`):** Mutual compatibility checking; enforces the rule that `"Anyone"` is the only preference that accepts `"Prefer not to say"`.
- **Server Validation (`compatibility.js`):** `validateJoinPayload` strictly verifies identity, deduplicates preferences, rejects unknown items or extra fields, and collapses `"Anyone"`.
- **Matchmaker Updates (`matchmaker.js`):** Longest-waiter-first queue ordering, synchronous atomic matching (zero awaits), disconnected socket pruning, and `MATCH_WITH_ANYONE` flag support.
- **Privacy & Telemetry:** Matched event carries only `sessionId` and caller role. Zero logging of identities or preferences.
- **Connection-Resilient UI (`App.jsx`):** Live server connection status indicator, disabled Start button when offline/submitting, 5-second request timeout with auto-leave, and graceful reconnect state management.

---

## Phase 3 Completed
- **Commit:** `a3f407c` ("Phase 3: in-memory queue and private session rooms")

---

## Phase 2 Completed
- **Commit:** `b62324a` ("Phase 2: WebRTC call between two tabs via bare signaling")

---

## Phase 1 Completed
- **Commit:** `7dccd36` ("Phase 1: project setup, docs and connection baseline")
