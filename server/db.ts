import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { DB_PATH, config } from './config.ts';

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
];

export function createCloudId(prefix: 'ch' | 'tr' | 'dr' | 'pub'): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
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
        updated_at: string;
      }
    | undefined;

  if (!row) {
    const now = nowIso();
    db.prepare(
      `INSERT INTO user_settings (owner_uid, simulation_mode, automation_enabled, free_tier_only, llm_provider, gemini_model, ollama_url, ollama_model, tts_provider, tts_voice, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ownerUid,
      config.simulationMode ? 1 : 0,
      0, // automation always off until explicitly enabled
      config.freeTierOnly ? 1 : 0,
      config.llmProvider,
      config.geminiModel,
      config.ollamaUrl,
      config.ollamaModel,
      config.ttsProvider,
      config.geminiTtsVoice || 'Kore',
      now,
    );
    row = db.prepare('SELECT * FROM user_settings WHERE owner_uid = ?').get(ownerUid) as typeof row;
  }
  return row!;
}

export const db = openDatabase();
