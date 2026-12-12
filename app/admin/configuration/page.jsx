import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { configurationState } from "../../../src/admin/configuration.js";
import { credentialSettings } from "../../../src/admin/credentials.js";
import { listWorkspaces } from "../../../src/admin/operations.js";
import { AdminShell, InvalidFilters, PageHeader, pageFilters } from "../components.jsx";
import { ConfigurationEditor } from "./editor.jsx";

export default async function ConfigurationPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const params = await searchParams;
  const filters = pageFilters(params);
  if (!filters) return <AdminShell email={session.email} current="configuration"><InvalidFilters path="/admin/configuration" /></AdminShell>;
  const { workspace } = filters;
  const space = workspace && (await listWorkspaces(session, { workspace })).items[0];
  if (workspace && !space) notFound();
  const [state, credentials] = await Promise.all([
    configurationState(session, workspace),
    workspace && credentialSettings(session, workspace),
  ]);
  return <AdminShell email={session.email} current="configuration" space={space} query={filters.q}>
    {!space && <PageHeader title="平台模型与能力" description="设置所有工作区的默认模型、可用能力和最低审批要求。单个账号的凭据请到工作区管理中设置。" />}
    <ConfigurationEditor key={`${workspace}/${state.version}/${state.effective.platformVersion}`}
      state={state} workspace={workspace} workspaceEmail={space?.email} credentials={credentials ?? {}} initialTab={params.tab} />
  </AdminShell>;
}
