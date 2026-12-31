import "./env";

// Deterministic, zero-cost defaults for the local e2e run (docker-compose
// Postgres + s3mock, heuristic segmenter, mock background provider). Values
// already present in the shell/.env for DB and storage are respected; pipeline
// choices are forced so the test never needs model weights or paid API keys.
process.env.DATABASE_URL ||=
  "postgresql://catalog_fixer:catalog_fixer_dev@localhost:5432/catalog_fixer";
process.env.STORAGE_DRIVER = "s3";
process.env.STORAGE_ENDPOINT ||= "http://localhost:9090";
process.env.STORAGE_REGION ||= "us-east-1";
process.env.STORAGE_BUCKET ||= "catalog-fixer";
process.env.STORAGE_ACCESS_KEY_ID ||= "test";
process.env.STORAGE_SECRET_ACCESS_KEY ||= "test";
process.env.SEGMENT_MODEL = "heuristic";
process.env.IMAGE_PROVIDER = "mock";
process.env.OCR_ENABLED = "false";
process.env.RATE_LIMIT_PER_SHOP_PER_MINUTE = "30";
process.env.PGBOSS_SCHEMA = "pgboss_e2e";
process.env.PIPELINE_RESUME_ON_START = "false";
process.env.LOG_LEVEL ||= "warn";
