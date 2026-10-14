# meta-coach

AI coaching chat with PDF RAG (Gemini + Neo4j) and application users stored as Neo4j `:User` nodes.

## Quick start

1. Copy env: `yarn setup-env` (or copy `.env.example` → `.env`)
2. Set `GEMINI_API_KEY` and Neo4j vars in `.env`
3. Put PDFs in `data/pdfs` (optional; used for RAG)
4. Install and run:

```bash
yarn
yarn dev
```

Open http://localhost:3000 (API also on port 3001).

## Neo4j setup

Required in `.env`:

```env
NEO4J_URI=neo4j://127.0.0.1:7687
NEO4J_USER=neo4j
NEO4J_PASSWORD=your-password
# NEO4J_DATABASE=neo4j
```

On startup the server:

- Verifies connectivity
- Creates RAG constraints + vector index (`:KnowledgeChunk`)
- Creates user constraints (`:User` unique `id` and `email`)

If Neo4j is missing or fails, chat still works without RAG, and user APIs return `503`.

## Users (Neo4j)

Users live in the **same Neo4j database** as knowledge chunks, as graph nodes:

```cypher
(:User {
  id: string,           // UUID
  email: string,        // unique, lowercased
  name: string,
  passwordHash: string, // scrypt salt:hash — never returned by the API
  createdAt: string     // ISO timestamp
})
```

Code:

| Piece | Path |
|--------|------|
| Schema constraints | `src/server/neo4j/schema.ts` → `ensureUserSchema` |
| Create / list / get / delete | `src/server/users.ts` |
| HTTP routes | `src/server/main.ts` |

Passwords are hashed with Node `crypto.scrypt` before write. Plain passwords are never stored.

## Login UI

The chat UI is **gated behind login**. On first visit you see Sign in / Create account. Accounts are stored as Neo4j :User nodes.

1. Open http://localhost:3000
2. Create an account (or sign in)
3. Chat loads after auth; use **Sign out** in the sidebar to return to login

Auth endpoints:
- POST /api/auth/register — { email, name, password }
- POST /api/auth/login — { email, password }

The signed-in user is kept in browser localStorage (meta-coach-auth-user-v1).

### API

Base URL when using `yarn dev`: `http://localhost:3001` (or the Vite proxy on `:3000` if configured).

#### Create user

```http
POST /api/users
Content-Type: application/json

{
  "email": "alex@example.com",
  "name": "Alex",
  "password": "at-least-8-chars"
}
```

Success `201`:

```json
{
  "user": {
    "id": "…",
    "email": "alex@example.com",
    "name": "Alex",
    "createdAt": "2026-07-22T10:00:00.000Z"
  }
}
```

Errors: `400` validation, `409` email already exists, `503` Neo4j down.

Example with curl:

```bash
curl -X POST http://localhost:3001/api/users \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"alex@example.com\",\"name\":\"Alex\",\"password\":\"secret123\"}"
```

#### List users

```http
GET /api/users
```

```json
{ "users": [ { "id": "…", "email": "…", "name": "…", "createdAt": "…" } ] }
```

#### Get one user

```http
GET /api/users/:id
```

#### Delete user

```http
DELETE /api/users/:id
```

Returns `204` on success, `404` if missing.

### Inspect in Neo4j Browser

```cypher
MATCH (u:User)
RETURN u.id, u.email, u.name, u.createdAt
ORDER BY u.createdAt DESC;
```

## RAG (PDFs)

- Drop PDFs into `data/pdfs` (or set `PDF_LIBRARY_DIR`)
- On startup (and via `POST /api/ingest/library`) text is chunked, embedded with Gemini, and stored as `:KnowledgeChunk` nodes
- Chat (`POST /api/chat`) retrieves similar chunks when Neo4j is ready

## Health

```http
GET /api/ready
```

Includes `neo4jRagReady`, `canChat`, `canIngestPdfs`, and `canManageUsers`.

## Chats linked to users (Neo4j)

Chats are stored in Neo4j and owned by each account:

```cypher
(:User)-[:HAS_CHAT]->(:Chat {
  id, title, updatedAt, createdAt, messagesJson
})
```

### Flow

1. Login/register returns a `sessionToken` (saved on the `:User` and in the browser).
2. Chat API calls send `Authorization: Bearer <sessionToken>`.
3. The server resolves that user, then only touches chats linked with `:HAS_CHAT`.
4. After login the UI calls `GET /api/chats`. Edits debounce-save via `PUT /api/chats/:id`.
5. Delete uses `DELETE /api/chats/:id` (or `DELETE /api/chats` to clear all).

Different accounts therefore get separate chat histories.

Code: `src/server/chats.ts`, routes in `src/server/main.ts`, client sync in `src/client/App.tsx`.

## Why Neo4j for users?

This app already uses Neo4j for RAG. Storing users there avoids a second database. Knowledge (`:KnowledgeChunk`) and accounts (`:User`) are separate labels in the same graph, so you can later relate them (e.g. `(u:User)-[:OWNS]->(c:KnowledgeChunk)`).