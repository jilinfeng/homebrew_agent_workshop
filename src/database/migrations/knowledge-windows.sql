ALTER TABLE kb_blocks ADD COLUMN origin integer;
-- Only reparse documents with an oversized block on their next scan. Keep
-- all other revision IDs and existing citations intact.
UPDATE kb_documents d SET parser='oversized-v1' WHERE EXISTS (
  SELECT FROM kb_blocks b WHERE (b.workspace_id,b.collection_id,b.document_id,b.revision_id)
    =(d.workspace_id,d.collection_id,d.id,d.revision_id) AND octet_length(b.body)>4096
);
