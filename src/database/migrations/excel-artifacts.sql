ALTER TABLE artifacts
  DROP CONSTRAINT artifacts_format_check,
  DROP CONSTRAINT artifacts_size_check,
  ADD CONSTRAINT artifacts_format_check CHECK (format IN ('html', 'csv', 'md', 'txt', 'json', 'xlsx')),
  ADD CONSTRAINT artifacts_size_check CHECK (size BETWEEN 1 AND CASE WHEN format = 'xlsx' THEN 1048576 ELSE 262144 END);

ALTER TABLE p5_chat_artifact_staging
  DROP CONSTRAINT p5_chat_artifact_staging_size_check,
  ADD CONSTRAINT p5_chat_artifact_staging_size_check
    CHECK (size BETWEEN 1 AND CASE WHEN lower(right(name, 5)) = '.xlsx' THEN 1048576 ELSE 262144 END);
