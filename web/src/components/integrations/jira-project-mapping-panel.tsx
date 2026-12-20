"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Link2,
  LoaderCircle,
  RefreshCw,
  Unlink,
} from "lucide-react";

import { listProjects } from "@/lib/projects-api";
import type { ProjectItem } from "@/types/project";
import {
  createJiraProjectMapping,
  deleteJiraProjectMapping,
  getJiraProjectMappings,
  getJiraProjects,
  type JiraProjectMapping,
  type JiraProjectOption,
} from "@/lib/integrations-api";

type JiraIntegrationItem = {
  id: string;
  provider: string;
  status: string;
  name: string;
};

const SELECT_CLASS =
  "h-10 w-full min-w-0 rounded-lg border border-[#30384a] bg-[#111722] px-3 text-sm text-[#e2e8f0] outline-none transition-colors hover:border-[#46516a] focus:border-[#00d995] focus:ring-2 focus:ring-[#00d995]/10 disabled:cursor-not-allowed disabled:opacity-50";

const SECONDARY_BUTTON =
  "inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-[#30384a] px-3 text-sm font-medium text-[#cbd5e1] transition-colors hover:border-[#46516a] hover:bg-[#202838] disabled:cursor-not-allowed disabled:opacity-40";

export function JiraProjectMappingPanel({
  integrations,
}: {
  integrations: JiraIntegrationItem[];
}) {
  const queryClient = useQueryClient();

  const jiraIntegrations = useMemo(
    () => integrations.filter((item) => item.provider === "jira"),
    [integrations],
  );

  const [integrationId, setIntegrationId] = useState(
    jiraIntegrations[0]?.id ?? "",
  );

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [jiraProjects, setJiraProjects] = useState<JiraProjectOption[]>([]);
  const [mappings, setMappings] = useState<JiraProjectMapping[]>([]);

  const [projectId, setProjectId] = useState("");
  const [jiraKey, setJiraKey] = useState("");

  const [loading, setLoading] = useState(false);
  const [loadingJira, setLoadingJira] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unlinkingId, setUnlinkingId] = useState("");
  const [confirmUnlinkId, setConfirmUnlinkId] = useState("");

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const selectedIntegrationIndex = jiraIntegrations.findIndex(
    (item) => item.id === integrationId,
  );

  const selectedIntegration =
    jiraIntegrations[selectedIntegrationIndex] ?? null;

  const connected = selectedIntegration?.status === "connected";

  const integrationMappings = useMemo(
    () => mappings.filter((item) => item.integration_id === integrationId),
    [mappings, integrationId],
  );

  const mappedKeys = useMemo(
    () =>
      new Set(
        integrationMappings.map((item) => item.jira_project_key.toLowerCase()),
      ),
    [integrationMappings],
  );

  const availableJiraProjects = useMemo(
    () =>
      jiraProjects.filter((item) => !mappedKeys.has(item.key.toLowerCase())),
    [jiraProjects, mappedKeys],
  );

  const allMapped =
    jiraProjects.length > 0 && availableJiraProjects.length === 0;

  const reload = useCallback(async () => {
    if (!jiraIntegrations.length) return;

    setLoading(true);
    setError("");

    try {
      const [projectsResult, mappingsResult] = await Promise.allSettled([
        listProjects(),
        getJiraProjectMappings(),
      ]);

      const errors: string[] = [];

      if (projectsResult.status === "fulfilled") {
        setProjects(projectsResult.value);
      } else {
        errors.push(
          `Could not load M.A.N.T.A. projects: ${errorText(projectsResult.reason)}`,
        );
      }

      if (mappingsResult.status === "fulfilled") {
        setMappings(mappingsResult.value);
      } else {
        errors.push(
          `Could not load Jira mappings: ${errorText(mappingsResult.reason)}`,
        );
      }

      setError(errors.join(" · "));
    } finally {
      setLoading(false);
    }
  }, [jiraIntegrations.length]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!jiraIntegrations.some((item) => item.id === integrationId)) {
      setIntegrationId(jiraIntegrations[0]?.id ?? "");
      setJiraProjects([]);
      setJiraKey("");
      setProjectId("");
    }
  }, [jiraIntegrations, integrationId]);

  // Automatically load Jira projects for the selected integration.
  useEffect(() => {
    if (!integrationId || !connected) {
      setJiraProjects([]);
      setJiraKey("");
      setLoadingJira(false);
      return;
    }

    let cancelled = false;

    const fetchProjects = async () => {
      setLoadingJira(true);
      setJiraProjects([]);
      setJiraKey("");
      setError("");

      try {
        const result = await getJiraProjects(integrationId);

        if (cancelled) return;

        setJiraProjects(result);
        setJiraKey("");
      } catch (reason) {
        if (!cancelled) {
          setError(`Could not retrieve Jira projects: ${errorText(reason)}`);
        }
      } finally {
        if (!cancelled) {
          setLoadingJira(false);
        }
      }
    };

    void fetchProjects();

    return () => {
      cancelled = true;
    };
  }, [integrationId, connected]);

  const switchIntegration = (direction: "previous" | "next") => {
    const nextIndex =
      selectedIntegrationIndex + (direction === "next" ? 1 : -1);

    const nextIntegration = jiraIntegrations[nextIndex];

    if (!nextIntegration) return;

    setIntegrationId(nextIntegration.id);
    setJiraProjects([]);
    setJiraKey("");
    setProjectId("");
    setError("");
    setNotice("");
  };

  const refreshJiraProjects = async () => {
    if (!integrationId || !connected) return;

    setLoadingJira(true);
    setError("");

    try {
      const result = await getJiraProjects(integrationId);

      setJiraProjects(result);

      const firstAvailable = result.find(
        (item) => !mappedKeys.has(item.key.toLowerCase()),
      );

      setJiraKey(firstAvailable?.key ?? "");
    } catch (reason) {
      setError(`Could not retrieve Jira projects: ${errorText(reason)}`);
    } finally {
      setLoadingJira(false);
    }
  };

  const save = async () => {
    if (!integrationId || !projectId || !jiraKey || !connected) return;

    setSaving(true);
    setError("");
    setNotice("");

    try {
      await createJiraProjectMapping({
        integration_id: integrationId,
        project_id: projectId,
        jira_project_key: jiraKey,
      });

      setNotice("Jira project successfully connected to M.A.N.T.A.");
      setProjectId("");
      setJiraKey("");

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["scope-creep"] }),
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
      ]);

      await reload();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  const unlink = async (mapping: JiraProjectMapping) => {
    setConfirmUnlinkId("");
    setUnlinkingId(mapping.id);
    setError("");
    setNotice("");

    try {
      await deleteJiraProjectMapping(mapping.id);

      setNotice(
        `${mapping.jira_project_key} was disconnected. Existing synchronized data was kept.`,
      );

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["scope-creep"] }),
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
      ]);

      await reload();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setUnlinkingId("");
    }
  };

  if (!jiraIntegrations.length) return null;

  return (
    <section
      className="overflow-hidden rounded-xl border border-[#252b3b] bg-[#161b26]"
      aria-labelledby="jira-mapping-heading"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#252b3b] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <h2
            id="jira-mapping-heading"
            className="text-base font-semibold text-[#e2e8f0]"
          >
            Jira project mappings
          </h2>

          <span className="rounded-full border border-[#30384a] bg-[#111722] px-2.5 py-1 text-xs text-[#a3aabd]">
            {mappings.length} mapped
          </span>
        </div>

        <button
          type="button"
          onClick={() => void reload()}
          disabled={loading}
          aria-label="Refresh mappings"
          className="flex size-9 items-center justify-center rounded-lg border border-[#30384a] text-[#a3aabd] transition-colors hover:bg-[#202838] disabled:opacity-40"
        >
          <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      <div className="space-y-4 p-4">
        {/* Selected integration */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-[#30384a] bg-[#202838] text-sm font-bold text-emerald-400">
              JR
            </div>

            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-[#e2e8f0]">
                {selectedIntegration?.name ?? "Jira integration"}
              </p>

              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 text-xs ${
                    connected ? "text-emerald-400" : "text-amber-400"
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${
                      connected ? "bg-emerald-400" : "bg-amber-400"
                    }`}
                  />
                  {connected ? "Connected" : "Inactive"}
                </span>

                {jiraIntegrations.length > 1 && (
                  <span className="text-xs text-[#7c839b]">
                    Integration {selectedIntegrationIndex + 1} of{" "}
                    {jiraIntegrations.length}
                  </span>
                )}
              </div>
            </div>
          </div>

          {jiraIntegrations.length > 1 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => switchIntegration("previous")}
                disabled={selectedIntegrationIndex <= 0 || loading || saving}
                aria-label="Previous Jira integration"
                className="flex size-9 items-center justify-center rounded-lg border border-[#30384a] text-[#cbd5e1] transition-colors hover:bg-[#202838] disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ChevronLeft className="size-4" />
              </button>

              <button
                type="button"
                onClick={() => switchIntegration("next")}
                disabled={
                  selectedIntegrationIndex < 0 ||
                  selectedIntegrationIndex >= jiraIntegrations.length - 1 ||
                  loading ||
                  saving
                }
                aria-label="Next Jira integration"
                className="flex size-9 items-center justify-center rounded-lg border border-[#30384a] text-[#cbd5e1] transition-colors hover:bg-[#202838] disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
          )}
        </div>

        {/* Mapping form */}
        <div className="rounded-xl border border-[#30384a] bg-[#111722]/70 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#e2e8f0]">
                Connect projects
              </h3>
              <p className="mt-1 text-xs text-[#8b93a7]">
                Link a Jira project with a M.A.N.T.A. project.
              </p>
            </div>

            {loadingJira && (
              <span className="flex items-center gap-2 text-xs text-[#a3aabd]">
                <LoaderCircle className="size-3.5 animate-spin" />
                Loading projects
              </span>
            )}
          </div>

          {!connected ? (
            <div className="flex items-center gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-3 text-sm text-amber-300">
              <CircleAlert className="size-4 shrink-0" />
              This Jira integration is inactive. Reconnect it to continue.
            </div>
          ) : (
            <>
              <div className="grid gap-3 md:grid-cols-[1fr_auto_1fr] md:items-end">
                <div className="min-w-0">
                  <label
                    htmlFor="jira-project-select"
                    className="mb-1.5 block text-xs font-medium text-[#a3aabd]"
                  >
                    Jira project
                  </label>

                  <select
                    id="jira-project-select"
                    className={SELECT_CLASS}
                    value={jiraKey}
                    onChange={(event) => setJiraKey(event.target.value)}
                    disabled={loadingJira || !availableJiraProjects.length}
                  >
                    <option value="">
                      {loadingJira
                        ? "Loading Jira projects..."
                        : !jiraProjects.length
                          ? "No Jira projects available"
                          : allMapped
                            ? "All projects already mapped"
                            : "Select Jira project"}
                    </option>

                    {availableJiraProjects.map((item) => (
                      <option key={item.id} value={item.key}>
                        {item.key} — {item.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="hidden h-10 items-center justify-center md:flex">
                  <Link2 className="size-5 text-[#64748b]" />
                </div>

                <div className="min-w-0">
                  <label
                    htmlFor="manta-project-select"
                    className="mb-1.5 block text-xs font-medium text-[#a3aabd]"
                  >
                    M.A.N.T.A. project
                  </label>

                  <select
                    id="manta-project-select"
                    className={SELECT_CLASS}
                    value={projectId}
                    onChange={(event) => setProjectId(event.target.value)}
                  >
                    <option value="">Select M.A.N.T.A. project</option>

                    {projects.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} ({item.slug})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs text-[#8b93a7]">
                    {loadingJira
                      ? "Retrieving Jira projects..."
                      : allMapped
                        ? "All Jira projects are connected."
                        : jiraProjects.length
                          ? `${availableJiraProjects.length} projects available`
                          : "Jira projects will load automatically."}
                  </span>

                  <button
                    type="button"
                    onClick={() => void refreshJiraProjects()}
                    disabled={loadingJira || loading}
                    className="inline-flex items-center gap-1.5 text-xs text-[#a3aabd] transition-colors hover:text-emerald-400 disabled:opacity-40"
                  >
                    <RefreshCw
                      className={`size-3.5 ${
                        loadingJira ? "animate-spin" : ""
                      }`}
                    />
                    Refresh
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void save()}
                  disabled={
                    saving ||
                    loading ||
                    loadingJira ||
                    !projectId ||
                    !jiraKey ||
                    !connected
                  }
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#00d995] px-4 text-sm font-semibold text-[#06251c] transition-colors hover:bg-[#00edaa] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {saving ? (
                    <LoaderCircle className="size-4 animate-spin" />
                  ) : (
                    <Link2 className="size-4" />
                  )}
                  Connect projects
                </button>
              </div>
            </>
          )}
        </div>

        {/* Feedback */}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {notice && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-sm text-emerald-300"
          >
            <Check className="mt-0.5 size-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {/* Existing mappings */}

        {/* Existing mappings */}
        <div>
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#e2e8f0]">
              Connected projects
            </h3>
            <span className="text-xs text-[#8b93a7]">
              {integrationMappings.length}{" "}
              {integrationMappings.length === 1 ? "mapping" : "mappings"}
            </span>
          </div>

          <div className="space-y-2">
            {loading ? (
              <div className="flex items-center justify-center gap-2 rounded-lg border border-[#30384a] py-6 text-sm text-[#8b93a7]">
                <LoaderCircle className="size-4 animate-spin" />
                Loading mappings...
              </div>
            ) : integrationMappings.length ? (
              integrationMappings.map((mapping) => (
                <div
                  key={mapping.id}
                  className="group flex flex-wrap items-center gap-3 rounded-xl border border-[#30384a] bg-[#111722]/60 px-4 py-3 transition-colors hover:border-[#46516a] hover:bg-[#1a2230]"
                >
                  {/* Jira project */}
                  <div className="flex min-w-[140px] flex-1 items-center gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-sky-400/15 bg-sky-400/10">
                      <span className="font-mono text-xs font-semibold text-sky-300">
                        {mapping.jira_project_key}
                      </span>
                    </div>

                    <div className="min-w-0">
                      <p className="text-xs text-[#7c8ba5]">JIRA PROJECT</p>
                      <p className="mt-0.5 truncate text-sm font-semibold text-[#e2e8f0]">
                        {mapping.jira_project_key}
                      </p>
                    </div>
                  </div>

                  {/* Connection indicator */}
                  <div className="flex shrink-0 items-center gap-2 text-[#64748b]">
                    <div className="hidden h-px w-8 bg-[#3a4558] sm:block" />
                    <Link2 className="size-4" />
                    <div className="hidden h-px w-8 bg-[#3a4558] sm:block" />
                  </div>

                  {/* MANTA project */}
                  <div className="flex min-w-[140px] flex-1 items-center gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-emerald-400/15 bg-emerald-400/10">
                      <span className="text-sm font-bold text-emerald-400">
                        M
                      </span>
                    </div>

                    <div className="min-w-0">
                      <p className="text-xs text-[#7c8ba5]">
                        M.A.N.T.A. PROJECT
                      </p>
                      <p className="mt-0.5 truncate text-sm font-semibold text-[#e2e8f0]">
                        {mapping.project_name}
                      </p>
                    </div>
                  </div>

                  {/* Status and action */}
                  <div className="ml-auto flex flex-wrap items-center gap-2 sm:shrink-0 sm:gap-3">
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs ${
                        mapping.integration_active
                          ? "text-emerald-400"
                          : "text-amber-400"
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full ${
                          mapping.integration_active
                            ? "bg-emerald-400"
                            : "bg-amber-400"
                        }`}
                      />
                      {mapping.integration_active ? "Active" : "Inactive"}
                    </span>

                    {confirmUnlinkId === mapping.id ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[0.6875rem] text-red-300">
                          Unlink {mapping.jira_project_key}?
                        </span>
                        <button
                          type="button"
                          onClick={() => void unlink(mapping)}
                          disabled={unlinkingId === mapping.id}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#dc2626] px-2.5 text-xs font-semibold text-white hover:bg-[#b91c1c] disabled:opacity-50"
                        >
                          {unlinkingId === mapping.id && (
                            <LoaderCircle className="size-3 animate-spin" />
                          )}
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmUnlinkId("")}
                          disabled={unlinkingId === mapping.id}
                          className="inline-flex h-8 items-center rounded-lg border border-[#30384a] px-2.5 text-xs text-[#cbd5e1] hover:bg-white/[0.05] disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmUnlinkId(mapping.id)}
                        disabled={unlinkingId === mapping.id}
                        aria-label={`Unlink ${mapping.jira_project_key}`}
                        className="inline-flex h-9 items-center gap-2 rounded-lg border border-[#30384a] px-3 text-xs font-medium text-[#a3aabd] transition-colors hover:border-red-400/40 hover:bg-red-400/5 hover:text-red-300 disabled:opacity-50"
                      >
                        {unlinkingId === mapping.id ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <Unlink className="size-3.5" />
                        )}
                        Unlink
                      </button>
                    )}
                  </div>
                </div>
              ))
            ) : (
              <div className="rounded-xl border border-dashed border-[#3a4558] px-4 py-6 text-center">
                <Link2 className="mx-auto mb-2 size-5 text-[#64748b]" />
                <p className="text-sm font-medium text-[#cbd5e1]">
                  No connected projects yet
                </p>
                <p className="mt-1 text-xs text-[#8b93a7]">
                  Connect a Jira project to a M.A.N.T.A. project above.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function errorText(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : "Unknown error";

  if (message.toLowerCase() === "not found" || message.includes("404")) {
    return "API returned 404. Check that the backend Jira mapping endpoints are available.";
  }

  return message;
}
