"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Plus, RefreshCw, Users, UserPlus } from "lucide-react";
import {
  ModalCloseButton,
  ProjectModalShell,
} from "@/components/projects/project-modal-shell";
import {
  assignProjectMember,
  getProjectMembers,
  type ProjectMember,
} from "@/lib/projects-api";
import { getMembers } from "@/lib/members-api";
import type { WorkspaceMember } from "@/types/member";

interface TeamMembersTabProps {
  projectId: string;
  isTenantAdmin: boolean;
}

export function TeamMembersTab({
  projectId,
  isTenantAdmin,
}: TeamMembersTabProps) {
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMember[]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState("");
  const [allocatedFte, setAllocatedFte] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const assignTitleId = useId();

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const [projectMembers, allMembers] = await Promise.all([
        getProjectMembers(projectId),
        isTenantAdmin ? getMembers() : Promise.resolve([]),
      ]);

      setMembers(projectMembers);

      setWorkspaceMembers(
        allMembers.filter(
          (member) =>
            member.recordType !== "INVITATION" &&
            member.status === "ACTIVE" &&
            member.role === "DEVELOPER",
        ),
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load project members.",
      );
    } finally {
      setLoading(false);
    }
  }, [projectId, isTenantAdmin]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const availableDevelopers = useMemo(() => {
    const assignedIds = new Set(members.map((member) => member.user_id));
    return workspaceMembers.filter(
      (developer) => !assignedIds.has(developer.id),
    );
  }, [members, workspaceMembers]);

  const handleAssign = async () => {
    if (!selectedUserId) {
      setModalError("Please select a Developer.");
      return;
    }

    const fte = Number(allocatedFte);

    if (!Number.isFinite(fte) || fte < 0.1 || fte > 1) {
      setModalError("Allocation must be between 0.1 and 1.0.");
      return;
    }

    setSubmitting(true);
    setModalError(null);
    setError(null);
    setSuccess(null);

    try {
      await assignProjectMember(projectId, {
        user_id: selectedUserId,
        allocated_fte: fte,
      });

      setModalOpen(false);
      setModalError(null);
      setSelectedUserId("");
      setAllocatedFte("1");
      setSuccess("Developer successfully assigned to the project.");

      await loadData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : "Failed to assign Developer.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-xl border border-[#292e3d] bg-[#111522] p-6">
        <div className="h-5 w-48 animate-pulse rounded bg-[#252d3d]" />
        <div className="mt-4 h-16 animate-pulse rounded bg-[#191e2b]" />
      </div>
    );
  }

  return (
    <section
      data-testid="team-members-panel"
      className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-5 py-4">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-[#e2e8f0]">
            <Users className="size-4 text-[#36d5df]" />
            Project Team Members
          </h2>
          <p className="mt-1 text-xs text-[#929bad]">
            {members.length} assigned Developer{members.length === 1 ? "" : "s"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-[#292e3d] px-3 text-xs text-[#cbd5e1] hover:bg-[#252d3d]"
          >
            <RefreshCw className="size-3.5" />
            Refresh
          </button>

          {isTenantAdmin && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setModalError(null);
                setSuccess(null);
                setModalOpen(true);
              }}
              disabled={availableDevelopers.length === 0}
              className="inline-flex h-9 items-center gap-2 rounded-lg bg-[#16d99b] px-3.5 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="size-4" />
              Assign Developer
            </button>
          )}
        </div>
      </div>

      <div className="p-5">
        {error && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-[#f87171]/40 bg-[#f87171]/10 px-3.5 py-2.5 text-xs text-[#fca5a5]"
          >
            {error}
          </div>
        )}

        {success && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-[#00e599]/40 bg-[#103c32] px-3.5 py-2.5 text-xs text-[#00e599]"
          >
            {success}
          </div>
        )}

        {members.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <div className="flex size-12 items-center justify-center rounded-full bg-[#1d2230]">
              <Users className="size-5 text-[#929bad]" />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-[#e2e8f0]">
              No developers assigned
            </h3>
            <p className="mt-1 max-w-sm text-xs text-[#929bad]">
              Assign Developers to this project to grant them access to its
              project-level metrics.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left">
              <thead>
                <tr className="border-b border-[#292e3d] font-mono text-[0.6875rem] uppercase tracking-wider text-[#929bad]">
                  <th className="px-3 py-3">Developer</th>
                  <th className="px-3 py-3">Project Role</th>
                  <th className="px-3 py-3">Allocation</th>
                  <th className="px-3 py-3">Assigned At</th>
                </tr>
              </thead>
              <tbody>
                {members.map((member) => (
                  <tr
                    key={member.id}
                    className="border-b border-[#292e3d] last:border-0"
                  >
                    <td className="px-3 py-4">
                      <div className="text-sm font-medium text-[#e2e8f0]">
                        {member.full_name || member.email || member.user_id}
                      </div>
                      {member.email && (
                        <div className="mt-1 text-xs text-[#929bad]">
                          {member.email}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-4">
                      <span className="rounded-md border border-[#36d5df]/20 bg-[#36d5df]/10 px-2 py-1 text-[0.6875rem] text-[#36d5df]">
                        {member.project_role}
                      </span>
                    </td>
                    <td className="px-3 py-4 text-sm text-[#cbd5e1]">
                      {Math.round(member.allocated_fte * 100)}%
                    </td>
                    <td className="px-3 py-4 text-xs text-[#929bad]">
                      {new Date(member.assigned_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ProjectModalShell
        open={modalOpen}
        onClose={() => {
          if (!submitting) {
            setModalError(null);
            setModalOpen(false);
          }
        }}
        titleId={assignTitleId}
        dismissLocked={submitting}
        maxWidthClassName="max-w-md"
      >
        <div className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-[#103c32]">
                <UserPlus className="size-5 text-[#00e599]" />
              </div>
              <div>
                <h2
                  id={assignTitleId}
                  className="text-base font-semibold text-[#e2e8f0]"
                >
                  Assign Developer
                </h2>
                <p className="text-xs text-[#929bad]">
                  Add a workspace Developer to this project.
                </p>
              </div>
            </div>
            <ModalCloseButton
              onClick={() => {
                setModalError(null);
                setModalOpen(false);
              }}
              disabled={submitting}
            />
          </div>

          {modalError && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-[#f87171]/40 bg-[#f87171]/10 px-3.5 py-2.5 text-xs text-[#fca5a5]"
            >
              {modalError}
            </div>
          )}

          <div className="mt-5 space-y-4">
            <label className="block">
              <span className="mb-2 block text-xs font-medium text-[#cbd5e1]">
                Select Developer
              </span>
              <select
                value={selectedUserId}
                onChange={(event) => {
                  setSelectedUserId(event.target.value);
                  setModalError(null);
                }}
                className="h-10 w-full rounded-lg border border-[#292e3d] bg-[#0e121e] px-3 text-sm text-[#e2e8f0] outline-none focus:border-[#00e599]"
              >
                <option value="">Choose a Developer...</option>
                {availableDevelopers.map((developer) => (
                  <option key={developer.id} value={developer.id}>
                    {developer.name} ({developer.email})
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-2 block text-xs font-medium text-[#cbd5e1]">
                Allocation (FTE)
              </span>
              <input
                type="number"
                min="0.1"
                max="1"
                step="0.1"
                value={allocatedFte}
                onChange={(event) => {
                  setAllocatedFte(event.target.value);
                  setModalError(null);
                }}
                className="h-10 w-full rounded-lg border border-[#292e3d] bg-[#0e121e] px-3 text-sm text-[#e2e8f0] outline-none focus:border-[#00e599]"
              />
              <span className="mt-1 block text-[0.6875rem] text-[#929bad]">
                1.0 = 100% allocation
              </span>
            </label>
          </div>

          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => {
                setModalError(null);
                setModalOpen(false);
              }}
              className="h-9 rounded-lg border border-[#292e3d] px-4 text-xs text-[#cbd5e1] hover:bg-[#252d3d] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={submitting || !selectedUserId}
              onClick={() => void handleAssign()}
              className="h-9 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? "Assigning..." : "Assign"}
            </button>
          </div>
        </div>
      </ProjectModalShell>
    </section>
  );
}
