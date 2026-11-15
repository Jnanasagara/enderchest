# Guided infrastructure comes from the saved env files. Optional tuning,
# ENDER_BACKUP_ROOT and COMPOSE_PROJECT_NAME remain supported shell overrides.
foreach ($key in @("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "S3_ENDPOINT", "S3_PUBLIC_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_CORS_ORIGINS", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "GARAGE_RPC_SECRET", "MAINTENANCE_TOKEN", "BOOTSTRAP_ADMIN_EMAIL", "BOOTSTRAP_ADMIN_PASSWORD", "ENDER_STORAGE_ROOT", "PUBLIC_APP_URL", "PUBLIC_LINK_SECRET", "PUBLIC_MODE", "DOMAIN", "S3_PUBLIC_DOMAIN")) {
  [Environment]::SetEnvironmentVariable($key, $null, "Process")
}
