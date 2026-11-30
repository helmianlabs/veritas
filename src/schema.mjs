/**
 * Veritas SQLite Knowledge Graph Schema (deterministic, zero external deps).
 *
 * Nodes:
 *   - artifacts
 *   - claims
 *   - sources
 *   - clusters
 *
 * Edges:
 *   - artifact_supports_claim      (artifact -> supports -> claim)
 *   - claim_belongs_to_cluster     (claim    -> belongs_to -> cluster)
 *   - artifact_published_by_source (artifact -> published_by -> source)
 */

export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  canonical_uri TEXT,
  source_type TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clusters (
  cluster_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  canonical_url TEXT,
  local_path TEXT,
  retrieved_at TEXT NOT NULL,
  content_type TEXT,
  byte_length INTEGER,
  sha256 TEXT,
  raw_bytes BLOB,
  ingest_status TEXT NOT NULL CHECK (ingest_status IN ('ok', 'failed')),
  error_reason TEXT,
  CHECK (canonical_url IS NOT NULL OR local_path IS NOT NULL),
  CHECK (
    (
      ingest_status = 'failed'
      AND sha256 IS NULL
      AND raw_bytes IS NULL
      AND byte_length IS NULL
    )
    OR
    (
      ingest_status = 'ok'
      AND sha256 IS NOT NULL
      AND length(sha256) = 64
      AND sha256 NOT GLOB '*[^0-9a-f]*'
      AND raw_bytes IS NOT NULL
      AND byte_length = length(raw_bytes)
    )
  )
);

CREATE TABLE IF NOT EXISTS claims (
  claim_id TEXT PRIMARY KEY,
  statement TEXT NOT NULL CHECK (length(trim(statement)) > 0),
  status TEXT NOT NULL CHECK (status IN ('supported', 'named_gap')),
  gap_name TEXT,
  created_at TEXT NOT NULL,
  CHECK (
    (status = 'named_gap' AND gap_name IS NOT NULL AND length(trim(gap_name)) > 0)
    OR
    (status = 'supported' AND gap_name IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS artifact_supports_claim (
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
  claim_id TEXT NOT NULL REFERENCES claims(claim_id) ON DELETE CASCADE,
  excerpt TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, claim_id)
);

CREATE TABLE IF NOT EXISTS claim_belongs_to_cluster (
  claim_id TEXT NOT NULL REFERENCES claims(claim_id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL REFERENCES clusters(cluster_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (claim_id, cluster_id)
);

CREATE TABLE IF NOT EXISTS artifact_published_by_source (
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, source_id)
);

-- Enforce: only artifacts with ingest_status = 'ok' and a real 64-hex sha256 can support a claim.
CREATE TRIGGER IF NOT EXISTS trg_artifact_supports_claim_require_sha256
BEFORE INSERT ON artifact_supports_claim
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM artifacts
  WHERE artifact_id = NEW.artifact_id
    AND ingest_status = 'ok'
    AND sha256 IS NOT NULL
    AND length(sha256) = 64
)
BEGIN
  SELECT RAISE(ABORT, 'ARTIFACT_MISSING_REAL_SHA256');
END;

-- Enforce: no claim can be inserted directly as 'supported' without an existing valid supporting artifact.
CREATE TRIGGER IF NOT EXISTS trg_claims_require_artifact_on_insert
BEFORE INSERT ON claims
FOR EACH ROW
WHEN NEW.status = 'supported' AND NOT EXISTS (
  SELECT 1
  FROM artifact_supports_claim asc_e
  JOIN artifacts a ON a.artifact_id = asc_e.artifact_id
  WHERE asc_e.claim_id = NEW.claim_id
    AND a.ingest_status = 'ok'
    AND a.sha256 IS NOT NULL
    AND length(a.sha256) = 64
)
BEGIN
  SELECT RAISE(ABORT, 'CLAIM_REQUIRES_ARTIFACT_WITH_SHA256');
END;

-- Enforce: no claim can be updated to 'supported' without an existing valid supporting artifact.
CREATE TRIGGER IF NOT EXISTS trg_claims_require_artifact_on_update
BEFORE UPDATE OF status ON claims
FOR EACH ROW
WHEN NEW.status = 'supported' AND NOT EXISTS (
  SELECT 1
  FROM artifact_supports_claim asc_e
  JOIN artifacts a ON a.artifact_id = asc_e.artifact_id
  WHERE asc_e.claim_id = NEW.claim_id
    AND a.ingest_status = 'ok'
    AND a.sha256 IS NOT NULL
    AND length(a.sha256) = 64
)
BEGIN
  SELECT RAISE(ABORT, 'CLAIM_REQUIRES_ARTIFACT_WITH_SHA256');
END;

-- Promote claim from named_gap to supported once a valid supporting artifact edge is inserted.
CREATE TRIGGER IF NOT EXISTS trg_artifact_supports_claim_promote
AFTER INSERT ON artifact_supports_claim
FOR EACH ROW
BEGIN
  UPDATE claims
  SET status = 'supported', gap_name = NULL
  WHERE claim_id = NEW.claim_id;
END;

-- Demote claim back to named_gap if its last supporting artifact edge is deleted.
CREATE TRIGGER IF NOT EXISTS trg_artifact_supports_claim_demote
AFTER DELETE ON artifact_supports_claim
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM artifact_supports_claim asc_e
  JOIN artifacts a ON a.artifact_id = asc_e.artifact_id
  WHERE asc_e.claim_id = OLD.claim_id
    AND a.ingest_status = 'ok'
    AND a.sha256 IS NOT NULL
    AND length(a.sha256) = 64
)
BEGIN
  UPDATE claims
  SET status = 'named_gap',
      gap_name = 'ungrounded_claim:' || OLD.claim_id
  WHERE claim_id = OLD.claim_id;
END;

-- If an artifact transitions to failed / NULL sha256, revoke its supports edges (which demotes ungrounded claims).
CREATE TRIGGER IF NOT EXISTS trg_artifacts_revoke_support_on_fail
AFTER UPDATE OF ingest_status, sha256 ON artifacts
FOR EACH ROW
WHEN NEW.ingest_status != 'ok' OR NEW.sha256 IS NULL OR length(NEW.sha256) != 64
BEGIN
  DELETE FROM artifact_supports_claim WHERE artifact_id = NEW.artifact_id;
END;

-- Indexes for fast queries at 10,000+ records.
CREATE INDEX IF NOT EXISTS idx_artifacts_sha256 ON artifacts(sha256);
CREATE INDEX IF NOT EXISTS idx_artifacts_canonical_url ON artifacts(canonical_url);
CREATE INDEX IF NOT EXISTS idx_artifacts_local_path ON artifacts(local_path);
CREATE INDEX IF NOT EXISTS idx_artifacts_content_type ON artifacts(content_type);
CREATE INDEX IF NOT EXISTS idx_artifacts_ingest_status ON artifacts(ingest_status);
CREATE INDEX IF NOT EXISTS idx_artifacts_retrieved_at ON artifacts(retrieved_at);

CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);
CREATE INDEX IF NOT EXISTS idx_claims_gap_name ON claims(gap_name);

CREATE INDEX IF NOT EXISTS idx_sources_name ON sources(name);
CREATE INDEX IF NOT EXISTS idx_sources_canonical_uri ON sources(canonical_uri);
CREATE INDEX IF NOT EXISTS idx_sources_type ON sources(source_type);

CREATE INDEX IF NOT EXISTS idx_clusters_name ON clusters(name);

CREATE INDEX IF NOT EXISTS idx_asc_claim_id ON artifact_supports_claim(claim_id);
CREATE INDEX IF NOT EXISTS idx_cbtc_cluster_id ON claim_belongs_to_cluster(cluster_id);
CREATE INDEX IF NOT EXISTS idx_apbs_source_id ON artifact_published_by_source(source_id);

INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '1');
`;
