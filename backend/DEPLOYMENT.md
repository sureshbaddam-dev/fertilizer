# Backend deployment steps

## Database indexes (required on every deploy that adds or changes a model)

In production, MongoDB indexes are **not** created when the server starts. `autoIndex` is off when
`NODE_ENV=production` (`src/config/database.config.js`). Create them with the index script, which
never drops an index:

```bash
cd backend
npm run db:indexes:check    # read-only: lists missing indexes and any duplicate-data problems
npm run db:indexes:apply    # creates the missing indexes
```

1. Take a database backup first.
2. Run `db:indexes:check` and read its output. Resolve any reported duplicates before applying.
3. Run `db:indexes:apply`. Run it against staging first, then against production in a planned window.

Both commands use the database URI of the environment they run in (`MAIN_MONGODB_URI`, or `MONGO_URI`). Check which database that is
before running them.

### Indexes this release needs

| Collection | Index | Why |
|---|---|---|
| `revokedaccesstokens` | `{ expiresAt: 1 }`, `expireAfterSeconds: 0` (TTL) | Logged-out access tokens are kept here so a logout holds while Redis is down. Without this index the records are never removed. Logout still works, but the collection keeps growing. |

Verify after applying (mongosh):

```js
db.revokedaccesstokens.getIndexes()
// expect: { key: { expiresAt: 1 }, name: 'expiresAt_1', expireAfterSeconds: 0 }
```

## Redis

The API keeps working without Redis:
- rate limits are counted per server;
- logouts are checked in MongoDB.

`/health/ready` then reports `status: "degraded"` (HTTP 200). Alert on it, and restore Redis promptly:
while Redis is down, a client can make up to N × the limit across N servers.
