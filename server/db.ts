import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { DB_PATH, config } from './config.ts';
import { asDbClient, type DbClient } from './db/client.ts';

export const DEFAULT_NICHES = [
  'Gaming', 'Technology', 'Artificial Intelligence', 'Business', 'Finance', 'Education',
  'Motivation', 'Facts', 'History', 'Science', 'Entertainment', 'Movies and entertainment news',
  'Anime', 'Sports', 'Cricket', 'Football', 'Fitness', 'Health education', 'Travel', 'Food',
  'Cooking', 'Lifestyle', 'Fashion', 'Automobile', 'Real estate', 'News and current affairs',
  'Personal development', 'Other',
];

export function nowIso(): string {
  return new Date().toISOString();
}

export function openDatabase(dbPath: string = DB_PATH): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  seedDefaultNiches(db);
  seedDefaultTemplates(db);
  return db;
}

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_tenant_isolated_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        uid TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        display_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS niches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sensitivity TEXT NOT NULL DEFAULT 'standard',
        research_rules_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_niches_system_name
        ON niches(LOWER(name)) WHERE owner_uid IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_niches_owner_name
        ON niches(owner_uid, LOWER(name)) WHERE owner_uid IS NOT NULL;

      CREATE TABLE IF NOT EXISTS channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK(platform IN ('youtube', 'instagram')),
        external_id TEXT,
        niche_id INTEGER NOT NULL REFERENCES niches(id),
        language TEXT NOT NULL DEFAULT 'English',
        audience TEXT NOT NULL DEFAULT '',
        style TEXT NOT NULL DEFAULT 'Educational',
        tone TEXT NOT NULL DEFAULT 'Clear and informative',
        duration_seconds INTEGER NOT NULL DEFAULT 35,
        voice TEXT NOT NULL DEFAULT '',
        subtitle_style TEXT NOT NULL DEFAULT 'Bold',
        posts_per_day INTEGER NOT NULL DEFAULT 1,
        preferred_times_json TEXT NOT NULL DEFAULT '["12:30"]',
        publish_window_start TEXT NOT NULL DEFAULT '08:00',
        publish_window_end TEXT NOT NULL DEFAULT '22:00',
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        automation_mode TEXT NOT NULL DEFAULT 'manual',
        approval_required INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channels_owner ON channels(owner_uid);

      CREATE TABLE IF NOT EXISTS platform_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
        platform TEXT NOT NULL CHECK(platform IN ('youtube', 'instagram')),
        connected INTEGER NOT NULL DEFAULT 0,
        account_id TEXT NOT NULL DEFAULT '',
        account_label TEXT NOT NULL DEFAULT '',
        account_type TEXT NOT NULL DEFAULT '',
        granted_scopes TEXT NOT NULL DEFAULT '',
        token_ciphertext TEXT,
        expires_at TEXT,
        last_refreshed_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_accounts_owner ON platform_accounts(owner_uid);

      CREATE TABLE IF NOT EXISTS oauth_nonces (
        nonce TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL,
        platform TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS trends (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        niche_id INTEGER NOT NULL REFERENCES niches(id),
        channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
        topic TEXT NOT NULL,
        source_title TEXT NOT NULL,
        source_url TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT '',
        published_at TEXT,
        fetched_at TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        verification_note TEXT NOT NULL DEFAULT '',
        review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending', 'approved', 'rejected')),
        reviewed_at TEXT,
        keywords_json TEXT NOT NULL DEFAULT '[]',
        relevance REAL NOT NULL DEFAULT 0.5,
        trend_score REAL NOT NULL DEFAULT 0.5,
        reliability REAL NOT NULL DEFAULT 0.5,
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_trends_owner ON trends(owner_uid);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trends_owner_niche_url ON trends(owner_uid, niche_id, source_url);

      CREATE TABLE IF NOT EXISTS content_projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        trend_id INTEGER REFERENCES trends(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        hook TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'English',
        duration_seconds INTEGER NOT NULL DEFAULT 35,
        tone TEXT NOT NULL DEFAULT 'Educational',
        script TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        hashtags_json TEXT NOT NULL DEFAULT '[]',
        scenes_json TEXT NOT NULL DEFAULT '[]',
        claims_to_check_json TEXT NOT NULL DEFAULT '[]',
        source_urls_json TEXT NOT NULL DEFAULT '[]',
        sourced_facts_json TEXT NOT NULL DEFAULT '[]',
        creative_suggestions_json TEXT NOT NULL DEFAULT '[]',
        provider_name TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        approval_status TEXT NOT NULL DEFAULT 'pending_review' CHECK(approval_status IN ('pending_review', 'approved', 'rejected')),
        approved_at TEXT,
        rendered_path TEXT,
        render_encoder TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_owner ON content_projects(owner_uid);

      CREATE TABLE IF NOT EXISTS media_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        asset_type TEXT NOT NULL DEFAULT 'video',
        mime_type TEXT NOT NULL DEFAULT 'video/mp4',
        rights TEXT NOT NULL DEFAULT 'user_owned',
        rights_note TEXT NOT NULL DEFAULT '',
        duration_seconds REAL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assets_owner ON media_assets(owner_uid);

      CREATE TABLE IF NOT EXISTS publishing_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        content_id INTEGER REFERENCES content_projects(id) ON DELETE CASCADE,
        job_type TEXT NOT NULL DEFAULT 'render',
        status TEXT NOT NULL DEFAULT 'pending',
        stage TEXT NOT NULL DEFAULT 'queued',
        progress INTEGER NOT NULL DEFAULT 0,
        scheduled_at TEXT,
        next_retry_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        error TEXT,
        logs_json TEXT NOT NULL DEFAULT '[]',
        history_json TEXT NOT NULL DEFAULT '[]',
        platform_container_id TEXT,
        platform_post_id TEXT,
        platform_url TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_owner ON publishing_jobs(owner_uid);

      CREATE TABLE IF NOT EXISTS published_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        content_id INTEGER NOT NULL REFERENCES content_projects(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        platform_post_id TEXT NOT NULL,
        platform_url TEXT NOT NULL DEFAULT '',
        privacy_status TEXT NOT NULL DEFAULT 'private',
        scheduled_publish_at TEXT,
        published_at TEXT NOT NULL,
        UNIQUE(owner_uid, channel_id, content_id, platform)
      );
      CREATE INDEX IF NOT EXISTS idx_posts_owner ON published_posts(owner_uid);

      CREATE TABLE IF NOT EXISTS analytics_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        metric_source TEXT NOT NULL,
        time_range TEXT NOT NULL,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        error TEXT,
        fetched_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_owner ON analytics_snapshots(owner_uid);

      CREATE TABLE IF NOT EXISTS system_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'INFO',
        component TEXT NOT NULL,
        message TEXT NOT NULL,
        channel_id INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_logs_owner ON system_logs(owner_uid);

      CREATE TABLE IF NOT EXISTS user_settings (
        owner_uid TEXT PRIMARY KEY,
        simulation_mode INTEGER NOT NULL DEFAULT 1,
        automation_enabled INTEGER NOT NULL DEFAULT 0,
        llm_provider TEXT NOT NULL DEFAULT 'gemini',
        gemini_model TEXT NOT NULL DEFAULT '',
        ollama_model TEXT NOT NULL DEFAULT '',
        tts_provider TEXT NOT NULL DEFAULT 'none',
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'free_tier_and_default_bucket',
    sql: `
      ALTER TABLE content_projects ADD COLUMN staged_video_url TEXT;
      ALTER TABLE content_projects ADD COLUMN staged_storage_path TEXT;
      ALTER TABLE content_projects ADD COLUMN gemini_file_uri TEXT;
      ALTER TABLE user_settings ADD COLUMN free_tier_only INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 3,
    name: 'autopilot_and_channel_content_brief',
    sql: `
      ALTER TABLE channels ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'Educational Explainer';
      ALTER TABLE channels ADD COLUMN content_brief TEXT NOT NULL DEFAULT '';
      ALTER TABLE channels ADD COLUMN preferred_feed_url TEXT NOT NULL DEFAULT '';
      ALTER TABLE content_projects ADD COLUMN batch_id TEXT;
      ALTER TABLE content_projects ADD COLUMN scheduled_publish_at TEXT;
      ALTER TABLE content_projects ADD COLUMN auto_render INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE content_projects ADD COLUMN include_narration INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE content_projects ADD COLUMN auto_publish INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 4,
    name: 'per_user_ollama_url',
    sql: `
      ALTER TABLE user_settings ADD COLUMN ollama_url TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 5,
    name: 'rolling_brief_and_production_questions',
    sql: `
      ALTER TABLE content_projects ADD COLUMN wave_index INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE content_projects ADD COLUMN generate_at TEXT;
      ALTER TABLE content_projects ADD COLUMN production_brief_json TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 6,
    name: 'subtitles_and_upload_captions',
    sql: `
      ALTER TABLE content_projects ADD COLUMN subtitle_path TEXT;
      ALTER TABLE content_projects ADD COLUMN subtitle_style TEXT NOT NULL DEFAULT 'Bold';
      ALTER TABLE content_projects ADD COLUMN caption_text TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 7,
    name: 'cloud_sync_ids',
    sql: `
      ALTER TABLE channels ADD COLUMN cloud_id TEXT;
      ALTER TABLE trends ADD COLUMN cloud_id TEXT;
      ALTER TABLE content_projects ADD COLUMN cloud_id TEXT;
      ALTER TABLE published_posts ADD COLUMN cloud_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_owner_cloud ON channels(owner_uid, cloud_id) WHERE cloud_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trends_owner_cloud ON trends(owner_uid, cloud_id) WHERE cloud_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_owner_cloud ON content_projects(owner_uid, cloud_id) WHERE cloud_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_owner_cloud ON published_posts(owner_uid, cloud_id) WHERE cloud_id IS NOT NULL;
    `,
  },
  {
    version: 8,
    name: 'voiceover_visuals_and_ai_channel_agent',
    sql: `
      ALTER TABLE user_settings ADD COLUMN tts_voice TEXT NOT NULL DEFAULT 'Kore';
      ALTER TABLE channels ADD COLUMN agent_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE channels ADD COLUMN agent_goal TEXT NOT NULL DEFAULT '';
      ALTER TABLE channels ADD COLUMN agent_auto_approve INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE channels ADD COLUMN agent_last_run_at TEXT;

      CREATE TABLE IF NOT EXISTS agent_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        trigger_type TEXT NOT NULL DEFAULT 'manual',
        provider TEXT NOT NULL DEFAULT 'gemini',
        model TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'completed', 'failed')),
        summary TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        actions_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_owner ON agent_runs(owner_uid, channel_id, created_at DESC);
    `,
  },
  {
    version: 9,
    name: 'live_conversational_agent_messages',
    sql: `
      CREATE TABLE IF NOT EXISTS agent_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'agent')),
        text TEXT NOT NULL,
        actions_json TEXT NOT NULL DEFAULT '[]',
        steps_json TEXT NOT NULL DEFAULT '[]',
        analytics_json TEXT NOT NULL DEFAULT '{}',
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_owner ON agent_messages(owner_uid, channel_id, created_at ASC);
    `,
  },
  {
    version: 10,
    name: 'admin_portal_and_client_login_management',
    sql: `
      ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';
      ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE users ADD COLUMN company TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN notes TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN password_hash TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE users ADD COLUMN created_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN last_login_at TEXT;

      CREATE TABLE IF NOT EXISTS admin_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT 'Studio Administrator',
        password_hash TEXT NOT NULL,
        token_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 11,
    name: 'auth_provider_analytics_and_cloud_reset_flag',
    sql: `
      ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'firebase';
      ALTER TABLE user_settings ADD COLUMN cloud_purge_pending INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 12,
    name: 'ai_training_profiles_character_design_and_voice_effects',
    sql: `
      ALTER TABLE user_settings ADD COLUMN tts_effect TEXT NOT NULL DEFAULT 'studio';
      ALTER TABLE user_settings ADD COLUMN presenter_mode TEXT NOT NULL DEFAULT 'auto';
      ALTER TABLE user_settings ADD COLUMN active_training_profile_id INTEGER;
      ALTER TABLE channels ADD COLUMN training_profile_id INTEGER;
      ALTER TABLE content_projects ADD COLUMN training_profile_id INTEGER;
      ALTER TABLE content_projects ADD COLUMN presenter_mode TEXT NOT NULL DEFAULT 'auto';

      CREATE TABLE IF NOT EXISTS ai_training_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        name TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'character_and_script',
        base_provider TEXT NOT NULL DEFAULT 'gemini',
        base_model TEXT NOT NULL DEFAULT '',
        system_instructions TEXT NOT NULL DEFAULT '',
        style_rules TEXT NOT NULL DEFAULT '',
        sample_examples_json TEXT NOT NULL DEFAULT '[]',
        character_design_json TEXT NOT NULL DEFAULT '{}',
        ollama_custom_model TEXT NOT NULL DEFAULT '',
        last_trained_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_training_owner ON ai_training_profiles(owner_uid);
    `,
  },
  {
    version: 13,
    name: 'autonomous_platform_v2_tenants_workers_rag_storyteller_reports',
    sql: `
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        owner_uid TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free_autonomous',
        daily_publish_limit INTEGER NOT NULL DEFAULT 10,
        emergency_stop INTEGER NOT NULL DEFAULT 0,
        report_email TEXT NOT NULL DEFAULT '',
        report_timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tenants_owner ON tenants(owner_uid);

      CREATE TABLE IF NOT EXISTS tenant_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        uid TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL CHECK(role IN (
          'Super Admin', 'Tenant Admin', 'Channel Manager',
          'Editor', 'Creator', 'Viewer', 'Worker'
        )),
        active INTEGER NOT NULL DEFAULT 1,
        invited_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(tenant_id, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_members_uid ON tenant_members(uid, active);

      CREATE TABLE IF NOT EXISTS worker_devices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_uid TEXT NOT NULL,
        device_name TEXT NOT NULL,
        worker_uid TEXT NOT NULL DEFAULT '',
        token_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('online', 'busy', 'offline', 'revoked')),
        hardware_json TEXT NOT NULL DEFAULT '{}',
        ollama_models_json TEXT NOT NULL DEFAULT '[]',
        active_ollama_model TEXT NOT NULL DEFAULT '',
        active_job_id INTEGER,
        render_progress INTEGER NOT NULL DEFAULT 0,
        completed_jobs_count INTEGER NOT NULL DEFAULT 0,
        failed_jobs_count INTEGER NOT NULL DEFAULT 0,
        last_heartbeat_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_worker_devices_tenant ON worker_devices(tenant_id, owner_uid);

      CREATE TABLE IF NOT EXISTS video_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT,
        name TEXT NOT NULL,
        content_format TEXT NOT NULL DEFAULT 'short' CHECK(content_format IN ('short', 'long_video', 'storyteller')),
        aspect_ratio TEXT NOT NULL DEFAULT '9:16',
        duration_seconds INTEGER NOT NULL DEFAULT 35,
        subtitle_style TEXT NOT NULL DEFAULT 'Bold',
        presenter_mode TEXT NOT NULL DEFAULT 'auto',
        template_config_json TEXT NOT NULL DEFAULT '{}',
        is_system INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_video_templates_owner ON video_templates(owner_uid, content_format);

      CREATE TABLE IF NOT EXISTS video_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        content_id INTEGER REFERENCES content_projects(id) ON DELETE SET NULL,
        series_id TEXT NOT NULL,
        series_title TEXT NOT NULL DEFAULT '',
        episode_number INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        recap_summary TEXT NOT NULL DEFAULT '',
        continuity_notes TEXT NOT NULL DEFAULT '',
        next_episode_hook TEXT NOT NULL DEFAULT '',
        characters_json TEXT NOT NULL DEFAULT '[]',
        future_ideas_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(channel_id, series_id, episode_number)
      );
      CREATE INDEX IF NOT EXISTS idx_video_episodes_series ON video_episodes(owner_uid, channel_id, series_id, episode_number);

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE,
        source_type TEXT NOT NULL DEFAULT 'channel_learning',
        source_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        chunk_text TEXT NOT NULL DEFAULT '',
        chunk_index INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        embedding_json TEXT NOT NULL DEFAULT '[]',
        embedding_model TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_scope ON knowledge_chunks(tenant_id, owner_uid, channel_id);

      CREATE TABLE IF NOT EXISTS voice_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'gemini' CHECK(provider IN ('gemini', 'elevenlabs', 'local_tts', 'piper', 'coqui')),
        voice_id TEXT NOT NULL DEFAULT 'Kore',
        language TEXT NOT NULL DEFAULT 'English',
        effect_preset TEXT NOT NULL DEFAULT 'studio',
        character_role TEXT NOT NULL DEFAULT 'narrator',
        speaking_rate REAL NOT NULL DEFAULT 1.0,
        pitch REAL NOT NULL DEFAULT 0.0,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_voice_profiles_owner ON voice_profiles(owner_uid, channel_id);

      CREATE TABLE IF NOT EXISTS model_providers_config (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        provider_type TEXT NOT NULL CHECK(provider_type IN ('gemini', 'ollama')),
        display_name TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        default_model TEXT NOT NULL DEFAULT '',
        available_models_json TEXT NOT NULL DEFAULT '[]',
        routing_roles_json TEXT NOT NULL DEFAULT '[]',
        priority INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 60000,
        last_health_status TEXT NOT NULL DEFAULT 'unknown',
        last_latency_ms INTEGER,
        last_checked_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_uid, provider_type)
      );

      CREATE TABLE IF NOT EXISTS training_examples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
        training_profile_id INTEGER REFERENCES ai_training_profiles(id) ON DELETE CASCADE,
        user_prompt TEXT NOT NULL DEFAULT '',
        ideal_output TEXT NOT NULL DEFAULT '',
        content_format TEXT NOT NULL DEFAULT 'short',
        quality_score REAL NOT NULL DEFAULT 85,
        source_type TEXT NOT NULL DEFAULT 'manual',
        approved INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_training_examples_profile ON training_examples(owner_uid, training_profile_id);

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER,
        provider TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        operation TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        audio_seconds REAL NOT NULL DEFAULT 0,
        video_seconds REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        units REAL NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'ok',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_owner ON usage_ledger(tenant_id, owner_uid, created_at DESC);

      CREATE TABLE IF NOT EXISTS daily_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        report_date TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        recipient_email TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        summary_json TEXT NOT NULL DEFAULT '{}',
        delivery_status TEXT NOT NULL DEFAULT 'generated' CHECK(delivery_status IN ('generated', 'sent', 'failed', 'skipped')),
        delivery_provider TEXT NOT NULL DEFAULT '',
        error_message TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(owner_uid, report_date)
      );
      CREATE INDEX IF NOT EXISTS idx_daily_reports_owner ON daily_reports(owner_uid, report_date DESC);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        actor_uid TEXT NOT NULL,
        actor_role TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL DEFAULT '',
        details_json TEXT NOT NULL DEFAULT '{}',
        ip_address TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant ON audit_logs(tenant_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        channel_id INTEGER,
        content_id INTEGER,
        severity TEXT NOT NULL DEFAULT 'info' CHECK(severity IN ('info', 'warning', 'error', 'critical')),
        category TEXT NOT NULL DEFAULT 'system',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_owner ON notifications(owner_uid, read, created_at DESC);

      ALTER TABLE channels ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE channels ADD COLUMN content_format TEXT NOT NULL DEFAULT 'short';
      ALTER TABLE channels ADD COLUMN default_privacy_status TEXT NOT NULL DEFAULT 'private';
      ALTER TABLE channels ADD COLUMN execution_preference TEXT NOT NULL DEFAULT 'auto';
      ALTER TABLE channels ADD COLUMN series_memory_json TEXT NOT NULL DEFAULT '{}';

      ALTER TABLE content_projects ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE content_projects ADD COLUMN content_format TEXT NOT NULL DEFAULT 'short';
      ALTER TABLE content_projects ADD COLUMN aspect_ratio TEXT NOT NULL DEFAULT '9:16';
      ALTER TABLE content_projects ADD COLUMN chapters_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE content_projects ADD COLUMN series_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE content_projects ADD COLUMN episode_number INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE content_projects ADD COLUMN thumbnail_path TEXT;
      ALTER TABLE content_projects ADD COLUMN quality_checked INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE content_projects ADD COLUMN quality_issues_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE content_projects ADD COLUMN privacy_status TEXT NOT NULL DEFAULT 'private';

      ALTER TABLE publishing_jobs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE publishing_jobs ADD COLUMN execution_target TEXT NOT NULL DEFAULT 'cloud';
      ALTER TABLE publishing_jobs ADD COLUMN worker_id TEXT;
      ALTER TABLE publishing_jobs ADD COLUMN lease_token TEXT;
      ALTER TABLE publishing_jobs ADD COLUMN lease_expires_at TEXT;
      ALTER TABLE publishing_jobs ADD COLUMN heartbeat_at TEXT;
      ALTER TABLE publishing_jobs ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE publishing_jobs ADD COLUMN result_json TEXT NOT NULL DEFAULT '{}';

      ALTER TABLE media_assets ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE platform_accounts ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE published_posts ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE ai_training_profiles ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE ai_training_profiles ADD COLUMN evaluation_score REAL NOT NULL DEFAULT 0;
      ALTER TABLE ai_training_profiles ADD COLUMN active_version INTEGER NOT NULL DEFAULT 1;

      ALTER TABLE user_settings ADD COLUMN routing_mode TEXT NOT NULL DEFAULT 'intelligent';
      ALTER TABLE user_settings ADD COLUMN ollama_timeout_ms INTEGER NOT NULL DEFAULT 45000;
      ALTER TABLE user_settings ADD COLUMN cloud_fallback_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE user_settings ADD COLUMN local_fallback_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE user_settings ADD COLUMN report_email TEXT NOT NULL DEFAULT '';
      ALTER TABLE user_settings ADD COLUMN daily_report_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE user_settings ADD COLUMN emergency_stop INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 14,
    name: 'meta_fb_config_id_in_user_settings',
    sql: `
      ALTER TABLE user_settings ADD COLUMN meta_fb_config_id TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 15,
    name: 'meta_fb_app_id_in_user_settings',
    sql: `
      ALTER TABLE user_settings ADD COLUMN meta_fb_app_id TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 16,
    name: 'timezone_and_schedule_timer_columns',
    sql: `
      ALTER TABLE user_settings ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';
      ALTER TABLE channels ADD COLUMN schedule_timer_time TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 17,
    name: 'phase2_routing_mode_data_deletion_and_daily_reports',
    sql: `
      UPDATE user_settings SET routing_mode = 'ollama_preferred' WHERE routing_mode = 'ollama_first';

      CREATE TABLE IF NOT EXISTS data_deletion_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        confirmation_code TEXT NOT NULL UNIQUE,
        signed_request_hash TEXT NOT NULL,
        meta_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed', 'failed')),
        revoked_accounts_count INTEGER NOT NULL DEFAULT 0,
        affected_tenants_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        requested_at TEXT NOT NULL,
        completed_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_data_deletion_hash ON data_deletion_requests(signed_request_hash);
      CREATE INDEX IF NOT EXISTS idx_data_deletion_meta_user ON data_deletion_requests(meta_user_id);

      CREATE TABLE IF NOT EXISTS daily_reports_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL DEFAULT '',
        owner_uid TEXT NOT NULL,
        report_date TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        recipient_email TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        summary_json TEXT NOT NULL DEFAULT '{}',
        delivery_status TEXT NOT NULL DEFAULT 'generated' CHECK(delivery_status IN ('pending', 'generated', 'stored_in_app', 'sent', 'delivered', 'failed', 'skipped')),
        delivery_provider TEXT NOT NULL DEFAULT '',
        error_message TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        locked_at TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT '',
        UNIQUE(owner_uid, report_date)
      );

      INSERT INTO daily_reports_v2 (
        id, tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
        summary_json, delivery_status, delivery_provider, error_message, attempts,
        locked_at, sent_at, created_at, updated_at
      )
      SELECT
        id, tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
        summary_json,
        CASE
          WHEN delivery_status = 'sent' AND delivery_provider = 'in_app' THEN 'stored_in_app'
          ELSE delivery_status
        END,
        delivery_provider, error_message,
        CASE WHEN delivery_status IN ('sent', 'failed') THEN 1 ELSE 0 END,
        NULL, sent_at, created_at, COALESCE(sent_at, created_at)
      FROM daily_reports;

      DROP TABLE daily_reports;
      ALTER TABLE daily_reports_v2 RENAME TO daily_reports;
      CREATE INDEX IF NOT EXISTS idx_daily_reports_owner ON daily_reports(owner_uid, report_date DESC);
    `,
  },
  {
    version: 18,
    name: 'offline_first_queue_statuses_and_runtime_state',
    sql: `
      CREATE TABLE IF NOT EXISTS publishing_jobs_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        content_id INTEGER REFERENCES content_projects(id) ON DELETE CASCADE,
        job_type TEXT NOT NULL DEFAULT 'render',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (
          'draft',
          'pending',
          'generating',
          'rendering',
          'running',
          'ready',
          'scheduled',
          'waiting_for_internet',
          'uploading',
          'published',
          'failed',
          'needs_review',
          'canceled'
        )),
        stage TEXT NOT NULL DEFAULT 'queued',
        progress INTEGER NOT NULL DEFAULT 0,
        scheduled_at TEXT,
        original_scheduled_at TEXT,
        next_retry_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        error TEXT,
        last_error_code TEXT,
        is_permanent_error INTEGER NOT NULL DEFAULT 0,
        status_reason TEXT NOT NULL DEFAULT '',
        network_blocked_at TEXT,
        logs_json TEXT NOT NULL DEFAULT '[]',
        history_json TEXT NOT NULL DEFAULT '[]',
        platform_container_id TEXT,
        platform_post_id TEXT,
        platform_url TEXT,
        external_post_id TEXT,
        external_post_url TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT '',
        execution_target TEXT NOT NULL DEFAULT 'cloud',
        worker_id TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT NOT NULL DEFAULT '{}'
      );

      INSERT INTO publishing_jobs_v2 (
        id, owner_uid, channel_id, content_id, job_type, status, stage, progress,
        scheduled_at, original_scheduled_at, next_retry_at, attempts, max_attempts,
        error, last_error_code, is_permanent_error, status_reason, network_blocked_at,
        logs_json, history_json, platform_container_id, platform_post_id, platform_url,
        external_post_id, external_post_url, idempotency_key, created_at, updated_at,
        tenant_id, execution_target, worker_id, lease_token, lease_expires_at,
        heartbeat_at, payload_json, result_json
      )
      SELECT
        id, owner_uid, channel_id, content_id, job_type, status, stage, progress,
        scheduled_at, scheduled_at, next_retry_at, attempts, max_attempts,
        error, NULL, 0, '', NULL,
        logs_json, history_json, platform_container_id, platform_post_id, platform_url,
        platform_post_id, platform_url, idempotency_key, created_at, updated_at,
        COALESCE(tenant_id, ''), COALESCE(execution_target, 'cloud'), worker_id, lease_token,
        lease_expires_at, heartbeat_at, COALESCE(payload_json, '{}'), COALESCE(result_json, '{}')
      FROM publishing_jobs;

      DROP TABLE publishing_jobs;
      ALTER TABLE publishing_jobs_v2 RENAME TO publishing_jobs;
      CREATE INDEX IF NOT EXISTS idx_jobs_owner ON publishing_jobs(owner_uid);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_sched ON publishing_jobs(status, scheduled_at, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_tenant_status ON publishing_jobs(tenant_id, status);

      CREATE TABLE IF NOT EXISTS system_runtime_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        automation_state TEXT NOT NULL DEFAULT 'running' CHECK(automation_state IN ('running', 'paused', 'stopped')),
        internet_online INTEGER NOT NULL DEFAULT 0,
        youtube_api_status TEXT NOT NULL DEFAULT 'unknown' CHECK(youtube_api_status IN ('unknown', 'available', 'unavailable', 'degraded')),
        instagram_api_status TEXT NOT NULL DEFAULT 'unknown' CHECK(instagram_api_status IN ('unknown', 'available', 'unavailable', 'degraded')),
        ollama_online INTEGER NOT NULL DEFAULT 0,
        ollama_url TEXT NOT NULL DEFAULT '',
        ollama_models_json TEXT NOT NULL DEFAULT '[]',
        last_connectivity_check_at TEXT,
        last_internet_recovery_at TEXT,
        last_daily_workflow_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO system_runtime_state (
        id, automation_state, internet_online, youtube_api_status, instagram_api_status,
        ollama_online, ollama_url, ollama_models_json, updated_at
      ) VALUES (1, 'running', 0, 'unknown', 'unknown', 0, '', '[]', datetime('now'));

      ALTER TABLE channels ADD COLUMN ai_model_override TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 19,
    name: 'restore_paused_emergency_job_status',
    sql: `
      CREATE TABLE IF NOT EXISTS publishing_jobs_v3 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uid TEXT NOT NULL,
        channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        content_id INTEGER REFERENCES content_projects(id) ON DELETE CASCADE,
        job_type TEXT NOT NULL DEFAULT 'render',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (
          'draft',
          'pending',
          'generating',
          'rendering',
          'running',
          'ready',
          'scheduled',
          'waiting_for_internet',
          'uploading',
          'published',
          'paused_emergency',
          'failed',
          'needs_review',
          'canceled'
        )),
        stage TEXT NOT NULL DEFAULT 'queued',
        progress INTEGER NOT NULL DEFAULT 0,
        scheduled_at TEXT,
        original_scheduled_at TEXT,
        next_retry_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        error TEXT,
        last_error_code TEXT,
        is_permanent_error INTEGER NOT NULL DEFAULT 0,
        status_reason TEXT NOT NULL DEFAULT '',
        network_blocked_at TEXT,
        logs_json TEXT NOT NULL DEFAULT '[]',
        history_json TEXT NOT NULL DEFAULT '[]',
        platform_container_id TEXT,
        platform_post_id TEXT,
        platform_url TEXT,
        external_post_id TEXT,
        external_post_url TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT '',
        execution_target TEXT NOT NULL DEFAULT 'cloud',
        worker_id TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT NOT NULL DEFAULT '{}'
      );

      INSERT INTO publishing_jobs_v3 (
        id, owner_uid, channel_id, content_id, job_type, status, stage, progress,
        scheduled_at, original_scheduled_at, next_retry_at, attempts, max_attempts,
        error, last_error_code, is_permanent_error, status_reason, network_blocked_at,
        logs_json, history_json, platform_container_id, platform_post_id, platform_url,
        external_post_id, external_post_url, idempotency_key, created_at, updated_at,
        tenant_id, execution_target, worker_id, lease_token, lease_expires_at,
        heartbeat_at, payload_json, result_json
      )
      SELECT
        id, owner_uid, channel_id, content_id, job_type, status, stage, progress,
        scheduled_at, original_scheduled_at, next_retry_at, attempts, max_attempts,
        error, last_error_code, is_permanent_error, status_reason, network_blocked_at,
        logs_json, history_json, platform_container_id, platform_post_id, platform_url,
        external_post_id, external_post_url, idempotency_key, created_at, updated_at,
        tenant_id, execution_target, worker_id, lease_token, lease_expires_at,
        heartbeat_at, payload_json, result_json
      FROM publishing_jobs;

      DROP TABLE publishing_jobs;
      ALTER TABLE publishing_jobs_v3 RENAME TO publishing_jobs;
      CREATE INDEX IF NOT EXISTS idx_jobs_owner ON publishing_jobs(owner_uid);
      CREATE INDEX IF NOT EXISTS idx_jobs_status_sched ON publishing_jobs(status, scheduled_at, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_tenant_status ON publishing_jobs(tenant_id, status);
    `,
  },
  {
    version: 20,
    name: 'stage_b_review_mode_and_gemini_expiry',
    sql: `
      ALTER TABLE channels ADD COLUMN publishing_mode TEXT NOT NULL DEFAULT 'review' CHECK(publishing_mode IN ('review', 'full_auto'));
      ALTER TABLE content_projects ADD COLUMN gemini_file_name TEXT;
      ALTER TABLE content_projects ADD COLUMN gemini_file_expires_at TEXT;
      ALTER TABLE content_projects ADD COLUMN approved_by TEXT;

      -- Enforce Review Mode as the hard default for all existing channels until explicitly opted in.
      UPDATE channels
      SET publishing_mode = 'review',
          approval_required = 1,
          agent_auto_approve = 0;

      -- Protect any existing auto-scheduled publish jobs from firing without explicit human approval.
      UPDATE publishing_jobs
      SET status = 'needs_review',
          stage = 'review_mode_hold',
          status_reason = 'Held by Stage B Review Mode safeguard; explicit human approval required.'
      WHERE status = 'scheduled'
        AND stage = 'agent_scheduled_publish';
    `,
  },
  {
    version: 21,
    name: 'partial_build_checkpoints_and_offline_retry',
    sql: `
      ALTER TABLE content_projects ADD COLUMN narration_path TEXT;
      ALTER TABLE content_projects ADD COLUMN narration_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE content_projects ADD COLUMN narration_error TEXT;
      ALTER TABLE content_projects ADD COLUMN narration_provider TEXT NOT NULL DEFAULT '';
      ALTER TABLE content_projects ADD COLUMN video_status TEXT NOT NULL DEFAULT 'pending';
      ALTER TABLE content_projects ADD COLUMN video_error TEXT;
      ALTER TABLE content_projects ADD COLUMN build_parts_json TEXT NOT NULL DEFAULT '{}';

      -- Backfill accurate initial part statuses for existing rows
      UPDATE content_projects
      SET video_status = CASE
        WHEN rendered_path IS NOT NULL OR staged_video_url IS NOT NULL THEN 'ready'
        WHEN status = 'failed' THEN 'failed'
        WHEN status = 'rendering' THEN 'rendering'
        ELSE 'pending'
      END
      WHERE video_status = 'pending';
    `,
  },
];

export function createCloudId(prefix: 'ch' | 'tr' | 'dr' | 'pub'): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

export function ensureDefaultTenantForUser(
  db: Database.Database,
  uid: string,
  email = '',
  displayName = '',
  defaultRole: 'Super Admin' | 'Tenant Admin' | 'Channel Manager' | 'Editor' | 'Creator' | 'Viewer' | 'Worker' = 'Tenant Admin',
): string {
  const existingMember = db
    .prepare('SELECT tenant_id FROM tenant_members WHERE uid = ? AND active = 1 ORDER BY id ASC LIMIT 1')
    .get(uid) as { tenant_id: string } | undefined;
  if (existingMember?.tenant_id) {
    return existingMember.tenant_id;
  }

  const cleanUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'user';
  const tenantId = `ten_${cleanUid}`;
  const slugBase = cleanUid.toLowerCase();
  const ts = nowIso();
  const label = displayName ? `${displayName} Workspace` : email ? `${email.split('@')[0]} Studio` : 'Studio Workspace';

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO tenants (id, name, slug, owner_uid, plan, daily_publish_limit, emergency_stop, report_email, report_timezone, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'free_autonomous', 10, 0, ?, ?, ?, ?)`,
    ).run(tenantId, label.slice(0, 120), slugBase, uid, email, config.timezone || 'Asia/Kolkata', ts, ts);

    db.prepare(
      `INSERT OR IGNORE INTO tenant_members (tenant_id, uid, email, role, active, invited_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(tenantId, uid, email, defaultRole, uid, ts, ts);

    db.prepare("UPDATE channels SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE content_projects SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE publishing_jobs SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE media_assets SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE platform_accounts SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE published_posts SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
    db.prepare("UPDATE ai_training_profiles SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')").run(tenantId, uid);
  });
  tx();
  return tenantId;
}

export async function ensureDefaultTenantForUserAsync(
  dbOrClient: Database.Database | DbClient,
  uid: string,
  email = '',
  displayName = '',
  defaultRole: 'Super Admin' | 'Tenant Admin' | 'Channel Manager' | 'Editor' | 'Creator' | 'Viewer' | 'Worker' = 'Tenant Admin',
): Promise<string> {
  const client = asDbClient(dbOrClient);
  const existingMember = await client.get<{ tenant_id: string }>(
    'SELECT tenant_id FROM tenant_members WHERE uid = ? AND active = 1 ORDER BY id ASC LIMIT 1',
    [uid],
  );
  if (existingMember?.tenant_id) {
    return existingMember.tenant_id;
  }

  const cleanUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'user';
  const tenantId = `ten_${cleanUid}`;
  const slugBase = cleanUid.toLowerCase();
  const ts = nowIso();
  const label = displayName ? `${displayName} Workspace` : email ? `${email.split('@')[0]} Studio` : 'Studio Workspace';

  await client.transaction(async (tx) => {
    const insertTenantSql =
      tx.dialect === 'postgres'
        ? `INSERT INTO tenants (id, name, slug, owner_uid, plan, daily_publish_limit, emergency_stop, report_email, report_timezone, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'free_autonomous', 10, 0, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`
        : `INSERT OR IGNORE INTO tenants (id, name, slug, owner_uid, plan, daily_publish_limit, emergency_stop, report_email, report_timezone, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'free_autonomous', 10, 0, ?, ?, ?, ?)`;
    await tx.run(insertTenantSql, [tenantId, label.slice(0, 120), slugBase, uid, email, config.timezone || 'Asia/Kolkata', ts, ts]);

    const insertMemberSql =
      tx.dialect === 'postgres'
        ? `INSERT INTO tenant_members (tenant_id, uid, email, role, active, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT (tenant_id, uid) DO NOTHING`
        : `INSERT OR IGNORE INTO tenant_members (tenant_id, uid, email, role, active, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)`;
    await tx.run(insertMemberSql, [tenantId, uid, email, defaultRole, uid, ts, ts]);

    await tx.run("UPDATE channels SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE content_projects SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE publishing_jobs SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE media_assets SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE platform_accounts SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE published_posts SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
    await tx.run("UPDATE ai_training_profiles SET tenant_id = ? WHERE owner_uid = ? AND (tenant_id IS NULL OR tenant_id = '')", [tenantId, uid]);
  });
  return tenantId;
}

export function seedDefaultTemplates(db: Database.Database): void {
  const existing = (db.prepare('SELECT COUNT(*) as c FROM video_templates WHERE is_system = 1').get() as { c: number })?.c || 0;
  if (existing > 0) return;
  const ts = nowIso();
  const templates = [
    {
      name: 'Crisp Fact & Explainer Short (9:16)',
      content_format: 'short',
      aspect_ratio: '9:16',
      duration_seconds: 35,
      subtitle_style: 'Bold',
      presenter_mode: 'auto',
      config: { hook_max_seconds: 3, scene_count: 5, lower_third_key_term: true, music_bed: 'subtle_ambient' },
    },
    {
      name: 'Deep Dive Documentary Long-Form (16:9)',
      content_format: 'long_video',
      aspect_ratio: '16:9',
      duration_seconds: 600,
      subtitle_style: 'Minimal',
      presenter_mode: 'photo_first',
      config: { chapters: 5, intro_seconds: 12, outro_seconds: 15, chapter_cards: true },
    },
    {
      name: 'Episodic Storyteller Serial (9:16 / 16:9)',
      content_format: 'storyteller',
      aspect_ratio: '9:16',
      duration_seconds: 60,
      subtitle_style: 'High Contrast',
      presenter_mode: 'character_only',
      config: { include_recap: true, recurring_cast: true, cliffhanger_outro: true },
    },
  ];
  const insert = db.prepare(
    `INSERT INTO video_templates (tenant_id, owner_uid, name, content_format, aspect_ratio, duration_seconds, subtitle_style, presenter_mode, template_config_json, is_system, created_at, updated_at)
     VALUES ('', NULL, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  const tx = db.transaction(() => {
    for (const t of templates) {
      insert.run(t.name, t.content_format, t.aspect_ratio, t.duration_seconds, t.subtitle_style, t.presenter_mode, JSON.stringify(t.config), ts, ts);
    }
  });
  tx();
}

export function ensureOwnerCloudIds(db: Database.Database, ownerUid: string): void {
  const tables: Array<{ table: 'channels' | 'trends' | 'content_projects' | 'published_posts'; prefix: 'ch' | 'tr' | 'dr' | 'pub' }> = [
    { table: 'channels', prefix: 'ch' },
    { table: 'trends', prefix: 'tr' },
    { table: 'content_projects', prefix: 'dr' },
    { table: 'published_posts', prefix: 'pub' },
  ];
  const tx = db.transaction(() => {
    for (const { table, prefix } of tables) {
      const missing = db
        .prepare(`SELECT id FROM ${table} WHERE owner_uid = ? AND (cloud_id IS NULL OR cloud_id = '')`)
        .all(ownerUid) as Array<{ id: number }>;
      if (missing.length === 0) continue;
      const upd = db.prepare(`UPDATE ${table} SET cloud_id = ? WHERE id = ? AND owner_uid = ?`);
      for (const row of missing) {
        upd.run(createCloudId(prefix), row.id, ownerUid);
      }
    }
  });
  tx();
}

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
      (r) => r.version,
    ),
  );

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const tx = db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.name,
        nowIso(),
      );
    });
    tx();
  }

  // Ensure any pre-existing v13 database missing aligned column names receives them idempotently
  const requiredColumns: Array<[string, string, string]> = [
    ['video_episodes', 'next_episode_hook', "TEXT NOT NULL DEFAULT ''"],
    ['video_episodes', 'future_ideas_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['knowledge_chunks', 'source_id', 'TEXT'],
    ['knowledge_chunks', 'chunk_text', "TEXT NOT NULL DEFAULT ''"],
    ['knowledge_chunks', 'chunk_index', 'INTEGER NOT NULL DEFAULT 0'],
    ['voice_profiles', 'effect_preset', "TEXT NOT NULL DEFAULT 'studio'"],
    ['training_examples', 'training_profile_id', 'INTEGER'],
    ['training_examples', 'user_prompt', "TEXT NOT NULL DEFAULT ''"],
    ['training_examples', 'ideal_output', "TEXT NOT NULL DEFAULT ''"],
    ['training_examples', 'quality_score', 'REAL NOT NULL DEFAULT 85'],
    ['training_examples', 'source_type', "TEXT NOT NULL DEFAULT 'manual'"],
    ['training_examples', 'approved', 'INTEGER NOT NULL DEFAULT 1'],
    ['daily_reports', 'subject', "TEXT NOT NULL DEFAULT ''"],
    ['daily_reports', 'delivery_provider', "TEXT NOT NULL DEFAULT ''"],
    ['daily_reports', 'error_message', 'TEXT'],
    ['usage_ledger', 'units', 'REAL NOT NULL DEFAULT 1'],
    ['notifications', 'content_id', 'INTEGER'],
    ['channels', 'publishing_mode', "TEXT NOT NULL DEFAULT 'review'"],
    ['content_projects', 'gemini_file_name', 'TEXT'],
    ['content_projects', 'gemini_file_expires_at', 'TEXT'],
    ['content_projects', 'approved_by', 'TEXT'],
    ['content_projects', 'narration_path', 'TEXT'],
    ['content_projects', 'narration_status', "TEXT NOT NULL DEFAULT 'pending'"],
    ['content_projects', 'narration_error', 'TEXT'],
    ['content_projects', 'narration_provider', "TEXT NOT NULL DEFAULT ''"],
    ['content_projects', 'video_status', "TEXT NOT NULL DEFAULT 'pending'"],
    ['content_projects', 'video_error', 'TEXT'],
    ['content_projects', 'build_parts_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['publishing_jobs', 'priority', 'INTEGER NOT NULL DEFAULT 100'],
    ['publishing_jobs', 'checkpoint_stage', "TEXT NOT NULL DEFAULT ''"],
    ['publishing_jobs', 'checkpoint_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['publishing_jobs', 'dead_letter_at', 'TEXT'],
  ];
  for (const [table, col, colDef] of requiredColumns) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colDef}`);
    }
  }
}

export function seedDefaultNiches(db: Database.Database): void {
  const highSensitivity = new Set(['Finance', 'Health education', 'News and current affairs']);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO niches (owner_uid, name, description, sensitivity, research_rules_json, created_at)
    VALUES (NULL, ?, ?, ?, '{}', ?)
  `);
  const tx = db.transaction(() => {
    const ts = nowIso();
    for (const name of DEFAULT_NICHES) {
      insert.run(name, '', highSensitivity.has(name) ? 'high' : 'standard', ts);
    }
  });
  tx();
}

export function addOwnerLog(
  db: Database.Database,
  ownerUid: string,
  component: string,
  message: string,
  channelId: number | null = null,
  level = 'INFO',
): void {
  db.prepare(
    'INSERT INTO system_logs (owner_uid, level, component, message, channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ownerUid, level, component, message, channelId, nowIso());
}

export function createNotification(
  db: Database.Database,
  input: {
    ownerUid: string;
    tenantId?: string;
    channelId?: number | null;
    contentId?: number | null;
    severity?: 'info' | 'warning' | 'error' | 'critical';
    category?: string;
    title: string;
    message: string;
    metadata?: Record<string, unknown>;
  },
): number {
  const tenantId = input.tenantId || ensureDefaultTenantForUser(db, input.ownerUid);
  const info = db
    .prepare(
      `INSERT INTO notifications (tenant_id, owner_uid, channel_id, content_id, severity, category, title, message, read, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      tenantId,
      input.ownerUid,
      input.channelId ?? null,
      input.contentId ?? null,
      input.severity || 'info',
      input.category || 'system',
      input.title.slice(0, 180),
      input.message.slice(0, 1000),
      JSON.stringify(input.metadata || {}),
      nowIso(),
    );
  return Number(info.lastInsertRowid);
}

export function recordUsageEntry(
  db: Database.Database,
  input: {
    ownerUid: string;
    tenantId?: string;
    channelId?: number | null;
    provider: string;
    model?: string;
    operation: string;
    inputTokens?: number;
    outputTokens?: number;
    audioSeconds?: number;
    videoSeconds?: number;
    latencyMs?: number;
    estimatedCostUsd?: number;
    units?: number;
    status?: string;
    metadata?: Record<string, unknown>;
  },
): void {
  try {
    const tenantId = input.tenantId || ensureDefaultTenantForUser(db, input.ownerUid);
    db.prepare(
      `INSERT INTO usage_ledger (
         tenant_id, owner_uid, channel_id, provider, model, operation,
         input_tokens, output_tokens, audio_seconds, video_seconds, latency_ms,
         estimated_cost_usd, units, status, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      input.ownerUid,
      input.channelId ?? null,
      input.provider,
      input.model || '',
      input.operation,
      Math.max(0, Math.round(input.inputTokens || 0)),
      Math.max(0, Math.round(input.outputTokens || 0)),
      Number(input.audioSeconds || 0),
      Number(input.videoSeconds || 0),
      Math.max(0, Math.round(input.latencyMs || 0)),
      Number(input.estimatedCostUsd || 0),
      Number(input.units ?? 1),
      input.status || 'ok',
      JSON.stringify(input.metadata || {}),
      nowIso(),
    );
  } catch {
    // Usage ledger tracking should never break core workflows
  }
}

export function getOrInitUserSettings(db: Database.Database, ownerUid: string) {
  let row = db
    .prepare('SELECT * FROM user_settings WHERE owner_uid = ?')
    .get(ownerUid) as
    | {
        owner_uid: string;
        simulation_mode: number;
        automation_enabled: number;
        free_tier_only: number;
        llm_provider: string;
        gemini_model: string;
        ollama_url: string;
        ollama_model: string;
        tts_provider: string;
        tts_voice: string;
        tts_effect?: string;
        presenter_mode?: string;
        active_training_profile_id?: number | null;
        cloud_purge_pending: number;
        routing_mode?: string;
        ollama_timeout_ms?: number;
        cloud_fallback_enabled?: number;
        local_fallback_enabled?: number;
        report_email?: string;
        daily_report_enabled?: number;
        emergency_stop?: number;
        meta_fb_config_id?: string;
        meta_fb_app_id?: string;
        timezone?: string;
        updated_at: string;
      }
    | undefined;

  if (!row) {
    const now = nowIso();
    const initialGeminiModel = (
      config.geminiModel || (config.geminiApiKey ? config.geminiAgentModel : '')
    ).trim();
    db.prepare(
      `INSERT INTO user_settings (owner_uid, simulation_mode, automation_enabled, free_tier_only, llm_provider, gemini_model, ollama_url, ollama_model, tts_provider, tts_voice, timezone, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ownerUid,
      config.simulationMode ? 1 : 0,
      config.automationEnabled ? 1 : 0,
      config.freeTierOnly ? 1 : 0,
      config.llmProvider,
      initialGeminiModel,
      config.ollamaUrl,
      config.ollamaModel,
      config.ttsProvider,
      config.geminiTtsVoice || 'Kore',
      config.timezone || 'Asia/Kolkata',
      now,
    );
    row = db.prepare('SELECT * FROM user_settings WHERE owner_uid = ?').get(ownerUid) as typeof row;
  }
  return row!;
}

export function openInitializedDatabase(dbPath: string = DB_PATH): Database.Database {
  const database = openDatabase(dbPath);
  seedDefaultTemplates(database);
  return database;
}

export const db = openInitializedDatabase();
