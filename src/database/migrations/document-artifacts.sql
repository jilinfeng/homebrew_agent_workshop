ALTER TABLE artifacts
  DROP CONSTRAINT artifacts_format_check,
  DROP CONSTRAINT artifacts_size_check,
  ADD CONSTRAINT artifacts_format_check CHECK (format IN ('html', 'csv', 'md', 'txt', 'json', 'xlsx', 'docx', 'pdf')),
  ADD CONSTRAINT artifacts_size_check CHECK (size BETWEEN 1 AND CASE WHEN format IN ('xlsx', 'docx', 'pdf') THEN 1048576 ELSE 262144 END);

ALTER TABLE p5_chat_artifact_staging
  DROP CONSTRAINT p5_chat_artifact_staging_size_check,
  ADD CONSTRAINT p5_chat_artifact_staging_size_check
    CHECK (size BETWEEN 1 AND CASE WHEN name ~* '[.](xlsx|docx|pdf)$' THEN 1048576 ELSE 262144 END);
