# Production source of truth

User instruction: work directly in the main checkouts under this directory. Do not create alternate worktrees or deployment copies.

Before changing code, verify the latest successful production deployment and its commit. Preserve that deployed code as the baseline; never deploy an older local checkout over it. Apply only the requested changes on top of that baseline.

The site/backend, admin portal, and client portal are separate Git repositories. Each must retain exactly one working tree, at its existing project path.

## Reservation payments

- Collect against the existing rental ID. Never create a replacement booking to get paid.
- Keep authorized staff collection and owner self-service available independently. Staff can collect through hosted Stripe Checkout or record cash and other external receipts. Preserve staff permissions and explicit saved-card confirmation.
- Every control labelled Stripe link must use a verified HTTPS checkout.stripe.com URL. Never substitute a portal URL. A client resuming a staff link must reuse the same session.
- Keep contact, identity and pricing checks for client self-service. Driver documents and the initial agreement remain pickup requirements. Collecting money must never mark these complete or authorize pickup.
- Recheck ownership, amount due, cancellations and pending receipts under the existing reservation locks. Never collect a paid balance twice. Preserve separate legitimate add-ons, credits and refunds.
- Before release, run the backend handler and full-schema payment tests plus the affected portal workflows. Include an unsigned reservation, duplicate collection, stale links, client and admin checkout, and payment confirmation. Use synthetic data and fake Stripe responses.
