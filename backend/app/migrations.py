from sqlalchemy import inspect, text
from .database import engine

def migrate_schema():
    """Small forward-only schema migrations; initial tables come from model metadata."""
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)"))
        versions={row[0] for row in conn.execute(text("SELECT version FROM schema_migrations"))}
        if 1 not in versions:
            cols={c["name"] for c in inspect(conn).get_columns("content_projects")}
            if "rendered_path" not in cols:
                conn.execute(text("ALTER TABLE content_projects ADD COLUMN rendered_path TEXT"))
            conn.execute(text("INSERT INTO schema_migrations(version) VALUES (1)"))
