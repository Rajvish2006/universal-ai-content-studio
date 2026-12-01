# Firestore Security Specification

## Data Invariants
1. A `UserProfile` document at `/users/{userId}` may only be created by an authenticated, email-verified user whose `request.auth.uid == userId`, with `role == "user"` (unless verified admin), and may only be read by the owner or an admin.
2. Only verified admins (either `exists(/databases/$(database)/documents/admins/$(request.auth.uid))` or the bootstrapped admin email `vraj56630@gmail.com` with `email_verified == true`) may read/write `/studioUsers/{studioUserId}` or `/admins/{adminId}`.
3. A `Channel` document at `/channels/{channelId}` must belong to `request.auth.uid` on creation (`ownerId == request.auth.uid`), and `ownerId` and `createdAt` are immutable.
4. A `ContentDraft` document at `/contentDrafts/{draftId}` must belong to `request.auth.uid` (`ownerId == request.auth.uid`), reference an existing `Channel` owned by the user via `exists()`/`get()`, and lock terminal `published` status against non-admin edits.
5. Every `create` checks exact required and allowed keys (`hasAll` + `hasOnly`), strict string sizes, bounded arrays (`.size() <= 20`), and server-enforced `request.time` timestamps.

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read/write to `/users/u1`
2. Unverified email trying to create `/users/u1`
3. User self-assigning `role: "admin"` on `/users/u1` create
4. User updating own `role` from `"user"` to `"admin"`
5. Non-owner reading `/users/otherUid` (PII leak test)
6. Unprivileged user reading or listing `/studioUsers`
7. Shadow update injecting extra ghost field `isVerified: true` into `/channels/c1`
8. Spoofed email header without `email_verified == true` claiming admin
9. Oversized 1500-char string in `channelId` path or `name` field
10. Creating `/contentDrafts/d1` referencing a non-existent `channelId`
11. Mutating `ownerId` or `createdAt` on `/channels/c1` update
12. Non-admin modifying a `ContentDraft` once `status == "published"`
