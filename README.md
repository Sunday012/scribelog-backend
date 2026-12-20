# Scribe Log backend

This Node service verifies payment activation codes and provisions church workspaces. Supabase Auth handles account creation and email confirmation. An activation code belongs to the purchaser's email and can create one workspace.

## Local setup

1. Apply the SQL migrations from the [frontend repository's Supabase migrations](https://github.com/Sunday012/scribelog/tree/main/supabase/migrations) in order. Then apply this backend's `supabase/migrations/202612150002_paid_onboarding.sql` to that same Supabase project.
2. Copy `.env.example` to `.env` and configure the Supabase URL, server-only service role key, and the frontend origin. Run `npm run start:supabase` with Node 22 or later.
3. Configure `VITE_SCRIBELOG_API_URL` in the frontend alongside its existing Supabase URL and public key. In Supabase Auth, enable email confirmation and allow the frontend's `/login` confirmation redirect.
4. Once payment has been confirmed, run `npm run issue-code -- purchaser@example.org 14`. Share the printed code with that purchaser. The second argument is the expiry in days. Codes are stored as hashes and the backend does not collect payment.

For production, deploy this service as a Node app over HTTPS and configure the Vercel frontend with its HTTPS URL. Set `SCRIBELOG_FRONTEND_ORIGIN` to the exact frontend origin. The app's IP limit is in memory. If the service is behind a proxy, configure per-client rate limiting at the proxy.

Run `npm test` to check the activation request handlers without cloud credentials.

## NestJS, Prisma Postgres, and Better Auth invitation service

The TypeScript invitation service runs separately from the existing Supabase activation service. It connects to Prisma Postgres through the PostgreSQL driver and stores Better Auth accounts and sessions in the same database.

- Install dependencies with `npm ci` and compile with `npm run build`. Configure the server's `DATABASE_URL` with the Prisma Postgres connection string and its required TLS settings. Run `npm run migrate:postgres` using the direct connection string. Then use the pooled connection string for `npm start`.
- Set `BETTER_AUTH_URL` to the public HTTPS origin serving both the auth routes and invitation API, and set `BETTER_AUTH_SECRET` to a random server-only secret. If using a reverse proxy, set `SCRIBELOG_TRUSTED_PROXY_IP` only for a proxy that appends the true client IP.
- Configure Resend for account email verification and Twilio for phone verification with the variables in `.env.example`. Email invitations use the same Resend sender as account verification. Code-only invitations are never emailed. If sending cannot be confirmed, the invite stays active for private sharing.
- Provision the first owner and their workspace through an authorised database setup using `app_workspace` and `app_workspace_member`. Membership uses the Better Auth user ID. Give each unit its own workspace row with its tier and parent.

The authenticated API has `GET /api/workspaces`, `POST /api/workspaces/:workspace/invitations` (optional `email` and `role`), `GET /api/workspaces/:workspace/invitations?offset=0`, `DELETE /api/workspaces/:workspace/invitations/:id` and `POST /api/invitations/redeem` with `{ "code": "..." }`. The issue endpoint returns the code only at generation. Same-origin browser calls use the Better Auth session cookie. The API checks membership before issuing, listing, or revoking invitations.

Set `TEST_DATABASE_URL` to an empty disposable PostgreSQL database and run `npm test` to test real database transactions and Better Auth sessions. The test captures verification emails and SMS codes locally. It does not contact delivery providers.

The deployed frontend still uses Supabase APIs. Connecting it requires wiring sign-in and workspace screens to this service, migrating existing memberships where needed, and handling activation and uploads before a production cutover.

## Bachs sandbox activation

This is a test-only one-time payment path, disabled by default. No price or
production credentials are configured. Use a dedicated sandbox deployment and
Prisma database. Do not enable it on a real workspace database.

1. Use the [Bachs sandbox](https://docs.bachs.io/integrate/sandbox) to create a
   fixed-price **one-time NGN product** and a sandbox key limited to payments
   read/write. Set `BACHS_SANDBOX_API_KEY`, `BACHS_SANDBOX_PRODUCT_ID`,
   `BACHS_SANDBOX_TEST_AMOUNT` (decimal NGN, matching the product exactly), and
   either `BACHS_SANDBOX_TEST_EMAIL` / `BACHS_SANDBOX_TEST_EMAILS` for an explicit list (up to 50), or
   `BACHS_SANDBOX_ALLOW_ANY_VERIFIED_EMAIL=true` for the specific Scribe Log staging preview.
   Open testing is ignored for all other origins and never permits phone-only accounts. Keep pricing there
   until a real price is approved.
2. Run the Postgres migration. Set
   `SCRIBELOG_ENABLE_SANDBOX_ACTIVATION=true` on the sandbox backend only.
   Configure its trusted browser origin as normal for Better Auth. For email
   verification, set a sending-only Resend key in `RESEND_API_KEY` and a
   sender on its verified domain in `SCRIBELOG_EMAIL_FROM`.
3. Use a verified account from the test email list in the connected workspace portal to enter
   a church name and open Bachs. Only use sandbox payment details. On return,
   select **Verify sandbox payment**. The server checks the checkout and
   associated payment directly with Bachs and provisions the Prisma workspace
   once. Refreshing or retrying the return does not create a second workspace.

The browser redirect is not payment proof. This test path does not perform
background fulfillment if the tester never returns, and does not migrate the
Supabase dashboard's modules or enable a production checkout.

The Church units directory shows an organisation-scoped FAC reference code (for example, `FAC-TAF-BR-01`). Existing units receive a code on migration; new units receive one on insert. Codes do not grant access and do not change when a unit or tier is renamed.
