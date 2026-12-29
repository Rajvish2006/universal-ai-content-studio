-- Run immediately AFTER bulk import into PostgreSQL to preserve ID high-water marks
BEGIN;
SELECT setval(pg_get_serial_sequence('agent_runs', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "agent_runs"), 1), 8), true);
SELECT setval(pg_get_serial_sequence('channels', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "channels"), 1), 2), true);
SELECT setval(pg_get_serial_sequence('content_projects', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "content_projects"), 1), 56), true);
SELECT setval(pg_get_serial_sequence('daily_reports', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "daily_reports"), 1), 1), true);
SELECT setval(pg_get_serial_sequence('niches', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "niches"), 1), 196), true);
SELECT setval(pg_get_serial_sequence('notifications', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "notifications"), 1), 1), true);
SELECT setval(pg_get_serial_sequence('platform_accounts', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "platform_accounts"), 1), 2), true);
SELECT setval(pg_get_serial_sequence('published_posts', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "published_posts"), 1), 10), true);
SELECT setval(pg_get_serial_sequence('publishing_jobs', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "publishing_jobs"), 1), 14), true);
SELECT setval(pg_get_serial_sequence('system_logs', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "system_logs"), 1), 24), true);
SELECT setval(pg_get_serial_sequence('tenant_members', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "tenant_members"), 1), 1), true);
SELECT setval(pg_get_serial_sequence('trends', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "trends"), 1), 500), true);
SELECT setval(pg_get_serial_sequence('usage_ledger', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "usage_ledger"), 1), 20), true);
SELECT setval(pg_get_serial_sequence('video_templates', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "video_templates"), 1), 3), true);
COMMIT;
