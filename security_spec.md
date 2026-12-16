# Security Specification & Payload-First Threat Model

## 1. Data Invariants
1. **PII Isolation**: Customer orders (`/orders/{orderId}`) contain PII (customerName, mobile, district, upazila, address) and MUST NEVER be readable (`get` or `list`) by unauthenticated visitors or non-admin users.
2. **Authoritative Pricing & Delivery Verification**: When a public visitor creates an order, Firestore Security Rules MUST verify `subtotal`, `deliveryCharge`, `grandTotal`, `status == 'pending'`, and disabled delivery zones against the server-stored `products/main` and `settings/site` documents so browser JS tampering cannot alter prices or delivery fees.
3. **Immutable Order Ownership / Creation Metadata**: `orderCode`, `createdAt`, `items`, `subtotal`, `deliveryCharge`, and `grandTotal` are protected; `createdAt == request.time` on create and `createdAt == existing().createdAt` on update.
4. **Admin Authorization**: Administrative reads/writes to `/orders`, `/products`, `/settings`, `/faqs`, `/admins`, and `/admin_settings` require `isAdmin()`, verified via `/admins/$(request.auth.uid)` or verified primary admin email (`email_verified == true`).
5. **Path & Size Hardening**: Every document ID matches `^[a-zA-Z0-9_\\-]+$` (max 128 chars) and all string/array fields are strictly bounded.

## 2. The "Dirty Dozen" Attack Payloads (All Must Fail with PERMISSION_DENIED)
1. **Unauthenticated Order Read**: Unauthenticated client runs `getDoc(doc(db, 'orders', 'ORD-1'))` -> DENIED.
2. **Unauthenticated Order List Scrape**: Unauthenticated client runs `getDocs(collection(db, 'orders'))` -> DENIED.
3. **Client Price Tampering**: Customer submits order with `subtotal: 1`, `grandTotal: 1` when `products/main` says 1 piece is `1050` -> DENIED.
4. **Client Delivery Fee Bypass**: Customer submits order for Chattogram with `deliveryCharge: 0` when `outsideDhakaCharge` is `130` -> DENIED.
5. **Fake Confirmed Order Injection**: Customer creates an order with `status: 'confirmed'` or `'delivered'` instead of `'pending'` -> DENIED.
6. **Disabled Area Bypass**: Customer submits order for a district listed in `settings/site.disabledDistricts` -> DENIED.
7. **Shadow Field Injection**: Customer includes `isAdmin: true` or `discountOverride: 999` in `/orders` payload -> DENIED by `hasOnly(...)`.
8. **Backdated Timestamp Spoofing**: Customer submits `createdAt: Timestamp(2020-01-01)` instead of `serverTimestamp()` -> DENIED by `createdAt == request.time`.
9. **ID Poisoning**: Client writes `/orders/../../admins/hack` or 1500-char doc ID -> DENIED by `isValidId()`.
10. **Non-Admin Product Price Defacement**: Signed-in non-admin user attempts `updateDoc(doc(db, 'products', 'main'), { currentPrice: 1 })` -> DENIED.
11. **Self-Promotion to Admin**: Signed-in non-admin user writes `/admins/<their_uid>` -> DENIED.
12. **Unverified Email Spoofing**: Account with `email == adminEmail` but `email_verified == false` (and not in `/admins`) attempts to read `/orders` -> DENIED.
