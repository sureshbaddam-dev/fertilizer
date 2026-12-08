# VEDIXA Fertilizer ERP

Multi-tenant SaaS for fertilizer, seed and pesticide shops: billing, inventory and batches, purchases, customer and supplier ledgers, reports, and Razorpay subscriptions, plus an admin control panel for running the platform.

## Apps

This is a monorepo with three independent apps. Each has its own `package.json` and is installed separately (there are no npm workspaces).

| Folder | What it is | Stack | Dev port |
| --- | --- | --- | --- |
| `backend/` | REST API (`/api/v1`) | Node.js, Express 5, Mongoose (MongoDB Atlas), Redis, JWT, Cloudinary, web-push | 5000 |
| `frontend/` | Shop-facing ERP app | React, Vite, Tailwind, React Query | 5173 |
| `admin-panel/` | Platform admin control panel | React, Vite, Tailwind | 5174 |

## Prerequisites

- Node.js 20 or newer
- A MongoDB database (Atlas or local)
- Redis (local `127.0.0.1:6379` is the default)
- Optional for local dev: Cloudinary, Razorpay, Google OAuth, SMTP and VAPID keys

## Setup

Each app reads its settings from a `.env` file copied from its `.env.example`. Real `.env` files are git-ignored; never commit them.

```bash
# Backend
cd backend
cp .env.example .env      # fill in MongoDB URIs, JWT secrets, Redis, and any integrations you need
npm install
npm run dev               # http://localhost:5000

# Shop app
cd ../frontend
cp .env.example .env      # point VITE_API_BASE_URL at http://localhost:5000/api/v1 for local work
npm install
npm run dev               # http://localhost:5173

# Admin panel
cd ../admin-panel
cp .env.example .env      # point VITE_API_URL at http://localhost:5000 for local work
npm install
npm run dev               # http://localhost:5174
```

From the repo root you can also run `npm run dev:backend`, `npm run dev:user` and `npm run dev:admin` once each app's dependencies are installed.

### Key backend variables

- `MAIN_MONGODB_URI`, `BACKUP_MONGODB_URI`: main and backup databases
- `JWT_SECRET`, `JWT_REFRESH_SECRET`: token signing secrets
- `ALLOWED_ORIGINS`: comma-separated origins allowed by CORS (add your frontend and admin URLs)
- `CLOUDINARY_*`: image storage. If these are unset, uploads fall back to `backend/uploads/` on local disk, which is git-ignored and is not kept on hosts with ephemeral disks.
- `RAZORPAY_*`, `GOOGLE_*`, `SMTP_*`, `VAPID_*`: payments, Google sign-in, email and push notifications

See `backend/.env.example` for the full list.

## Linting and builds

```bash
cd backend && npm run lint
cd frontend && npm run lint && npm run build
cd admin-panel && npm run build
```

There is no automated test suite yet.

## Deploy

- **Backend** runs on Render as a Node web service: root directory `backend`, build `npm install`, start `npm start`. Set every variable from `backend/.env.example` in the Render dashboard, with `NODE_ENV=production`. Cloudinary keys are required in production so uploaded images persist.
- **Shop app** (`frontend/`) and **admin panel** (`admin-panel/`) deploy to Vercel as separate projects with the matching root directory, build `npm run build`, output `dist`. Set the `VITE_*` variables in each Vercel project. Each folder's `vercel.json` adds the SPA rewrite and asset caching headers.
- After deploying new frontend URLs, add them to the backend's `ALLOWED_ORIGINS`.
