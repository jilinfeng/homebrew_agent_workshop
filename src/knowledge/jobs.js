export async function wake(client, workspace, project = null) {
  await client.query(
    `UPDATE kb_jobs j SET requested=requested+1, due=now(), error=NULL
    FROM kb_collections c WHERE c.workspace_id=$1 AND c.project_id IS NOT DISTINCT FROM $2::uuid
    AND c.enabled AND (j.workspace_id,j.collection_id)=(c.workspace_id,c.id)`,
    [workspace, project]
  );
}
