# ADR-050: Labyra Bench licensing: Google account as payer, signed offline licence, VietQR payment

> **Status**: Accepted (code ready, not yet deployed)
> **Date**: 2026-12-01
> **Phase**: bench-1 (round 582)

## Context

Labyra Bench is the desktop tool (Go launcher + single-page app on `http://labyra.localhost/`). To sell it as monthly plans we need
an account, a payment path that works in Vietnam without a registered business, and a check the desktop can do offline.

## Decision

| Question | Decision |
|---|---|
| Who pays | One Google account = one payer. Sign-in through Firebase Auth of `labyra-app-dev` (Google already enabled). |
| Where | A separate Functions codebase `bench` (`bench/functions`, one HTTPS function `bench`, asia-southeast1) and a Hosting target `bench` (`bench/web/login.html`). Nothing in the Labyra web app changes. |
| Data | Top-level `bench_accounts/{uid}`, `bench_orders/{code}`, `bench_tx/{sepayId}`. Not under `tenants/`: a Bench account is a person, not a lab. Client access denied in `firestore.rules`. |
| Licence | Ed25519-signed JSON (`uid, email, plan, until, features, mid, iat, exp`), valid 7 days. The launcher embeds the public key and checks it offline; renews it twice a day while online. |
| Seats | 2 machines per account (a machine idle for 30 days frees its seat). A third machine must release one. |
| Refresh | At sign-in each machine gets a random refresh secret; the server keeps only its SHA-256. Renewal = uid + machine id + secret. |
| Payment | Bank transfer by VietQR (`vietqr.app/img`), memo = order code `LB` + 8 chars. SePay webhook with HMAC-SHA256 (`X-SePay-Signature`, `X-SePay-Timestamp`, 5 min window); deduplicated on the SePay `id`; answers `{"success": true}`. |
| Plans | `sv` 99 000 đ, `nc` 349 000 đ per month (lab plan 2 990 000 đ for 10 seats, sold by contact for now); 12 months cost 10; founders 50 %. Switching plan converts the days left at the price ratio. |
| USD | Payers outside Vietnam pay in USD by card through Paddle Billing (merchant of record; Stripe does not onboard Vietnam sellers). The server creates one Paddle transaction per order (non-catalog price on the catalog product, `custom_data.code` = order code) and returns its checkout URL (`pay.html?_ptxn=`). Webhook `/paddle`: `Paddle-Signature` HMAC-SHA256 over `ts:body`, 5 min window, events `transaction.completed` / `transaction.paid`, deduplicated on the transaction id. Prices: Student 9 USD, Research 29 USD per month. |
| Gating | The licence carries feature names (`library, plot.basic, plot.full, structure.view, structure.build, spectra, ask, qe, qe.ssh`); the app asks `lbHas(feature)`. Until `BETA_UNTIL` every account gets every feature. bench-4 (2026-12-03): no trial, `BETA_UNTIL` in the past; Free = library, exercises and writing tools, own plots, structure viewing, spectra with sample data; Student adds own spectra, asking, the structure builder; Research adds Quantum ESPRESSO. Without the launcher only Free works. |

## Consequences

- No card data, no payment gateway contract; SePay sees only the incoming transfers of the receiving account.
- Underpaid or unmatched transfers are recorded in `bench_tx` with `result` and need a manual decision.
- A licence copied to another computer fails the machine check; editing it breaks the signature.
- Deployment needs: the key pair (`bench/tools/make-keys.mjs`), two secrets, the bank params, a Hosting site, the site's domain in Auth authorized domains, and the SePay webhook URL.
