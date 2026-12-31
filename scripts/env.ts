// Loads .env for standalone scripts (worker, e2e). Existing env vars win.
try {
  process.loadEnvFile?.(".env");
} catch {
  // no .env file; rely on process env
}
