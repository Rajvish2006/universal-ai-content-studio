# Firestore Security Specification

## Data Invariants
1. A `UserProfile` document at `/users/{userId}` may only be created by an authenticated, email-verified user whose `request.auth.uid == userId`, with `role == "user"` (unless verified admin), and may only be read by the owner or an admin.
2. Only verified admins (`exists(/databases/$(database)/documents/admins/$(request.auth.uid))` or `vraj56630@gmail.com` with `email_verified == true`) may read/write `/studioUsers/{studioUserId}` or `/admins/{adminId}`.
3. A `Tenant` (`/tenants/{tenantId}`) and `TenantMember` (`/tenantMembers/{memberId}`) isolate workspaces across the 7 RBAC roles (`Super Admin`, `Tenant Admin`, `Channel Manager`, `Editor`, `Creator`, `Viewer`, `Worker`). Non-admins cannot self-escalate roles or mutate `tenantId`/`ownerId`/`createdAt`.
4. `/channelCredentials/{credentialId}` is strictly denied (`allow read, write: if false`) for all client SDK requests so OAuth refresh tokens and API secrets are never exposed to the browser or Windows worker.
5. `WorkerDevice` (`/workerDevices/{deviceId}`) belongs to an explicit `ownerId` + `tenantId` + `workerUid`; a worker device may only update telemetry (`status`, `activeOllamaModel`, `renderProgress`, `lastHeartbeatAt`, `updatedAt`) when matching `workerUid == request.auth.uid`.
6. `Channel` (`/channels/{channelId}`), `ResearchTrend` (`/trends/{trendId}`), `ContentDraft` (`/contentDrafts/{draftId}`), `VideoProject` (`/videoProjects/{projectId}`), `VideoEpisode` (`/videoEpisodes/{episodeId}`), `MediaAsset` (`/assets/{assetId}`), `TrainingProfile` (`/trainingProfiles/{profileId}`), `KnowledgeChunk` (`/knowledgeChunks/{chunkId}`), and `VoiceProfile` (`/voiceProfiles/{profileId}`) enforce strict `ownerId == request.auth.uid` (or Admin) boundaries, immutable ownership, bounded lists (`.size() <= 20`), and server-enforced `request.time`.
7. `PublishedPost` (`/publishedPosts/{postId}`), `PublishRecord` (`/publishRecords/{recordId}`), `UsageLedgerEntry` (`/usageLedger/{entryId}`), `DailyReport` (`/dailyReports/{reportId}`), and `AuditLog` (`/auditLogs/{logId}`) are append-only / immutable against non-admin tampering.
8. Every `create` verifies exact required + allowed keys (`hasAll` + `hasOnly`), regex-validated document IDs (`isValidId()`), strict field size bounds, and `request.time` timestamps.

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read/write to `/users/u1` or `/tenants/t1`
2. Unverified email trying to create `/userSettings/u1`
3. User self-assigning `role: "admin"` on `/users/u1` or `role: "Super Admin"` on `/tenantMembers/m1`
4. User reading `/channelCredentials/c1` (must always deny client SDK)
5. Non-owner reading `/userSettings/otherUid`, `/knowledgeChunks/otherChunk`, or `/workerDevices/otherWorker`
6. Unprivileged user reading or listing `/studioUsers` or `/auditLogs` across tenants
7. Shadow update injecting extra ghost field `isVerified: true` into `/channels/c1`
8. Spoofed email header without `email_verified == true` claiming admin
9. Oversized 1500-char string in `channelId` path or `name` field
10. Creating `/contentDrafts/d1` or `/videoProjects/p1` referencing a non-existent or another user's `channelId`
11. Mutating `ownerId`, `tenantId`, or `createdAt` on updates
12. Non-admin modifying a `ContentDraft` once `status == "published"`, or mutating `/publishedPosts/p1` or `/usageLedger/u1`
