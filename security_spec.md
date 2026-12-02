# Firestore Security Specification

## Data Invariants
1. A `UserProfile` document at `/users/{userId}` may only be created by an authenticated, email-verified user whose `request.auth.uid == userId`, with `role == "user"` (unless verified admin), and may only be read by the owner or an admin.
2. Only verified admins (`exists(/databases/$(database)/documents/admins/$(request.auth.uid))` or `vraj56630@gmail.com` with `email_verified == true`) may read/write `/studioUsers/{studioUserId}` or `/admins/{adminId}`.
3. A `UserSettings` document at `/userSettings/{userId}` may only be created/updated/read/deleted by `isOwner(userId)` (where `ownerId == userId`) or `isAdmin()`.
4. A `Channel` document at `/channels/{channelId}` must belong to `request.auth.uid` on creation (`ownerId == request.auth.uid`), with immutable `ownerId`, `platform`, and `createdAt`.
5. A `ResearchTrend` document at `/trends/{trendId}` must belong to `request.auth.uid` (`ownerId == request.auth.uid`), and if `channelId != ""` it must reference an existing `Channel` owned by `request.auth.uid`.
6. A `ContentDraft` document at `/contentDrafts/{draftId}` must belong to `request.auth.uid` (`ownerId == request.auth.uid`), reference an existing `Channel` owned by the user via `exists()`/`get()`, and lock terminal `published` status against non-admin edits.
7. A `PublishedPost` document at `/publishedPosts/{postId}` must belong to `request.auth.uid`, reference existing owned `Channel` and `ContentDraft` documents, and is immutable once created (except admin cleanup or owner delete).
8. Every `create` checks exact required and allowed keys (`hasAll` + `hasOnly`), strict string sizes, bounded arrays (`.size() <= 20`), and server-enforced `request.time` timestamps (`createdAt`/`updatedAt`).

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read/write to `/users/u1`
2. Unverified email trying to create `/userSettings/u1`
3. User self-assigning `role: "admin"` on `/users/u1` create
4. User updating own `role` from `"user"` to `"admin"`
5. Non-owner reading `/userSettings/otherUid` or `/users/otherUid`
6. Unprivileged user reading or listing `/studioUsers`
7. Shadow update injecting extra ghost field `isVerified: true` into `/channels/c1`
8. Spoofed email header without `email_verified == true` claiming admin
9. Oversized 1500-char string in `channelId` path or `name` field
10. Creating `/contentDrafts/d1` referencing a non-existent or another user's `channelId`
11. Mutating `ownerId` or `createdAt` on `/channels/c1` or `/trends/t1` update
12. Non-admin modifying a `ContentDraft` once `status == "published"` or mutating `/publishedPosts/p1`
