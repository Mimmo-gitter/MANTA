"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, RefreshCw, Users } from "lucide-react";
import { useAuth } from "@/providers/auth-provider";
import { MembersTable } from "@/components/members/members-table";
import { InviteMemberDialog } from "@/components/members/invite-member-dialog";
import { GovernancePageHeader } from "@/components/ui/governance-theme";
import { getMembers } from "@/lib/members-api";
import type { WorkspaceMember } from "@/types/member";
import { usePermissions } from "@/hooks/use-permissions";

export default function AccessRolesPage() {
  const { email } = useAuth();
  const { can } = usePermissions();

  const canManageAccess = can("MANAGE_TENANT_USERS_AND_ROLES");
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState(false);

  const loadMembers = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const data = await getMembers(email);
      setMembers(data);
      setHasLoadedOnce(true);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : "Failed to load workspace members.",
      );
    } finally {
      setIsLoading(false);
    }
  }, [email]);

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  return (
    <>
      <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
        <GovernancePageHeader
        breadcrumbs={[{ label: "Administration" }, { label: "Access & Roles" }]}
        breadcrumbLabel="Members Breadcrumb"
        breadcrumbTestId="members-page-breadcrumb"
        title="Members & Access"
        titleTestId="members-page-title"
        help={{
          summary:
            "Manage workspace members, RBAC role assignments, and pending invitations.",
          points: [
            {
              label: "Role Changes",
              detail:
                "Click any member's role pill to update their workspace permissions.",
            },
            {
              label: "Invitations",
              detail:
                "Single-use invitation links remain valid for 48 hours and can be re-issued if expired.",
            },
            {
              label: "Sole Admin Protection",
              detail:
                "You cannot demote or remove yourself while you are the only active Tenant Admin.",
            },
          ],
        }}
        action={
          canManageAccess ? (
            <button
              type="button"
              data-testid="invite-member-btn"
              onClick={() => setIsInviteDialogOpen(true)}
              className="inline-flex h-10 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-[#16d99b] px-4 text-sm font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d]"
            >
              <span className="whitespace-pre">+ Invite Member</span>
            </button>
          ) : null
        }
      />

      {/* Content Area */}
      {isLoading && !hasLoadedOnce ? (
        <div className="flex h-[300px] w-full items-center justify-center rounded-xl border border-[#292e3d] bg-[#111522]">
          <div className="flex flex-col items-center gap-3 text-[#929bad]">
            <Users
              className="size-8 animate-pulse text-[#00e599]"
              aria-hidden="true"
            />
            <span className="text-[0.8125rem]">Loading workspace members...</span>
          </div>
        </div>
      ) : loadError ? (
        <div
          role="alert"
          data-testid="members-load-error"
          className="flex flex-col items-center justify-center gap-4 rounded-xl border border-[#ef4444]/30 bg-[#111522] p-8 text-center"
        >
          <div className="flex size-10 items-center justify-center rounded-full border border-[#ef4444]/30 bg-[#ef4444]/10 text-[#f87171]">
            <AlertCircle className="size-5" aria-hidden="true" />
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
              Unable to load workspace members
            </h2>
            <p className="max-w-md text-[0.8125rem] text-[#929bad]">{loadError}</p>
          </div>
          <button
            type="button"
            data-testid="members-retry-btn"
            onClick={() => void loadMembers()}
            className="inline-flex h-[36px] cursor-pointer items-center gap-2 rounded-lg border border-[#292e3d] bg-[#0e121e] px-4 text-[0.75rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599]"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      ) : (
        <MembersTable
          members={members}
          onMembersChange={loadMembers}
          onOpenInviteDialog={() => {
            if (canManageAccess) {
              setIsInviteDialogOpen(true);
            }
          }}
        />
      )}
      </div>

      {/* Invite Member Dialog Modal */}
      <InviteMemberDialog
        isOpen={canManageAccess && isInviteDialogOpen}
        onClose={() => setIsInviteDialogOpen(false)}
        onSuccess={loadMembers}
        existingMembers={members}
      />
    </>
  );
}
