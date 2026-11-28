# OmeGo - Project Folder Structure

This document outlines the unified Next.js 16 full-stack project layout. Frontend and backend are unified into a single full-stack Next.js project with App Router, React 19, and a custom Node.js server integrating Socket.IO.

```text
OmeGo/
├── .gitignore                      # Root ignore for OS files, dependencies, .next/, and local databases
├── .env.example                    # Unified environment configuration template
├── package.json                    # Unified Next.js dependencies, scripts, and engine constraints
├── next.config.mjs                 # Next.js 16 configuration (serverExternalPackages)
├── server.js                       # Custom Node.js HTTP server (Next.js + Socket.IO + Server Lifecycle)
├── README.md                       # Architecture, setup, development, and production deployment guide
├── AGENTS.md                       # Agent development guidelines (Ponytail mode)
├── memory.md                       # Project progress log and state tracker
├── SHUUP_PROJECT_BRIEF_FINAL.md   # Original customer specification
├── docs/                           # Central architectural and design documentation
│   ├── PRD.md                      # Product requirements and safety specification
│   ├── architecture.md             # System architecture, matching rules, and event contract
│   ├── folder-structure.md         # This folder layout documentation
│   ├── tech-stack-rules.md         # Implementation, technical, and security guidelines
│   ├── phases.md                   # 9-step development phases with acceptance criteria
│   ├── design.md                   # Visual system, layout, and component design specs
│   └── moderation-procedure.md     # Operational moderation, ban procedure, and incident response runbook
├── app/                            # Next.js 16 App Router
│   ├── layout.jsx                  # Root layout, viewport settings, and global stylesheet import
│   ├── page.jsx                    # Root home page (mounts ShuupApp Client Component)
│   ├── globals.css                 # Dual-panel video layout, bottom bar controls, and accessible styles
│   ├── health/
│   │   └── route.js                # GET /health Route Handler
│   └── api/
│       └── health/
│           └── route.js            # GET /api/health Route Handler
├── src/
│   ├── components/                 # React 19 Client UI Components ("use client")
│   │   ├── ShuupApp.jsx            # Primary client state machine (WebRTC, Socket.IO, consent, call views)
│   │   ├── ShuupLogo.jsx           # SVG retro TV logo
│   │   ├── ConsentGate.jsx         # 18+ tester consent gate and P2P notice
│   │   ├── ReportModal.jsx         # Accessible safety report modal (5 canonical categories)
│   │   ├── BlockConfirmModal.jsx   # Accessible block confirmation modal
│   │   └── PreviousPartnerNotice.jsx # 120s post-call grace countdown badge
│   ├── lib/                        # Client helper libraries
│   │   ├── webrtc.js               # WebRTC peer connection manager (STUN, candidate queue, stats inspection)
│   │   └── safety-helpers.js       # Pure client safety helper functions (validation, mapping, countdown)
│   └── server/                     # Server-only business logic (independent of Next.js)
│       ├── config.js               # Server configuration and environment guards
│       ├── socket-server.js        # Socket.IO connection lifecycle, event router, and grace sweeping
│       ├── matchmaker.js           # In-memory queue, synchronous atomic matching, session store
│       ├── compatibility.js        # Pure mutual compatibility rules and join-queue payload validator
│       ├── signaling.js            # WebRTC signaling router scoped strictly to paired partners
│       ├── ice.js                  # ICE server manager, cached TURN credential provider, STUN fallback
│       ├── safety.js               # Handshake auth, token hashing, rate limiting, reports, blocks & cooldown
│       └── storage/                # Storage adapters and queues
│           ├── index.js            # Storage adapter factory & schema validator
│           ├── postgres.js         # Supabase PostgreSQL adapter with RLS
│           ├── sqlite.js           # Native node:sqlite adapter for local dev & testing
│           ├── queue.js            # Non-blocking async queue with disk-spill durability
│           └── schema.sql          # PostgreSQL DDL with canonical constraints and RLS
├── scripts/                        # Database verification and migration utility scripts
│   ├── migrate-to-supabase.js
│   └── verify-supabase.js
└── test/                           # Unified test suite running via `node --test`
    ├── compatibility.test.js
    ├── matchmaker.test.js
    ├── lifecycle.test.js
    ├── connectivity.test.js
    ├── safety.test.js
    ├── storage.test.js
    ├── storage-durability.test.js
    ├── postgres-adapter.test.js
    ├── safety-helpers.test.js
    ├── next-integration.test.js    # End-to-end HTTP & Socket.IO integration tests
    └── production-server.test.js   # Production server boot and graceful shutdown verification
```
