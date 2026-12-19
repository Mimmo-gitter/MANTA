
"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Check,
  GitBranch,
  SlidersHorizontal,
} from "lucide-react";
import type { ProjectItem } from "@/types/project";

interface ADRGovernanceHeaderProps {
  projects: ProjectItem[];
  selectedScope: string;
  onScopeChange: (scope: string) => void;
}

export function ADRGovernanceHeader({
  projects,
  selectedScope,
  onScopeChange,
}: ADRGovernanceHeaderProps) {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setIsOpen(false);
    }

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  const selectedProject = projects.find(
    (project) => selectedScope === `project:${project.id}` ||
      project.repositories?.some(
        (repo) => selectedScope === `repository:${repo.id}`,
      ),
  );

  const selectedRepository = projects
    .flatMap((project) => project.repositories ?? [])
    .find((repo) => selectedScope === `repository:${repo.id}`);

  const selectedLabel =
    selectedScope === "all"
      ? "All Scopes"
      : selectedScope.startsWith("project:")
        ? selectedProject?.name ?? "Selected Project"
        : selectedRepository?.full_name ?? "Selected Repository";

  function selectScope(scope: string) {
    onScopeChange(scope);
    setIsOpen(false);
  }

  return (
    <header className="w-full">
      <div className="mb-4 flex items-center gap-3 text-[0.6875rem] font-medium tracking-[0.12em]">
        <span className="text-[#8b978e]">
          GOVERNANCE &amp; AUDIT
        </span>
        <span className="text-[#566176]">/</span>
        <span className="text-[#00e599]">
          PENDING APPROVALS
        </span>
      </div>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-[1.75rem] font-semibold leading-tight tracking-tight text-[#e2e4ef]">
            ADR Governance
          </h1>

          <p className="mt-1 max-w-[650px] text-sm leading-[1.3125rem] text-[#b0c1b6]">
            Review and verify sanitized architectural decision records
            before indexing into tenant vector repository.
          </p>
        </div>

        {/* Scope Dropdown */}
        <div
          ref={dropdownRef}
          className="relative z-10 shrink-0 self-start lg:mt-3"
        >
          <button
            type="button"
            onClick={() => setIsOpen((prev) => !prev)}
            aria-expanded={isOpen}
            aria-haspopup="true"
            className={`
              flex min-w-0 max-w-full items-center gap-3 sm:min-w-[260px]
              rounded-md border px-4 py-3
              transition-colors duration-150
              ${
                isOpen
                  ? "border-[#00b88a] bg-[#151b29]"
                  : "border-[#252d3d] bg-[#0c111b] hover:border-[#46536a]"
              }
            `}
          >
            <SlidersHorizontal className="h-4 w-4 shrink-0 text-[#89978e]" />

            <span className="text-[0.6875rem] font-medium tracking-[0.08em] text-[#89978e]">
              SCOPE:
            </span>

            <span className="max-w-[200px] flex-1 truncate text-left text-xs font-medium text-[#d0d5df]">
              {selectedLabel}
            </span>

            <ChevronDown
              className={`h-4 w-4 shrink-0 text-[#89978e] transition-transform duration-200 ${
                isOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {isOpen && (
            <div
              role="menu"
              className="
                absolute left-0 top-full z-20 mt-2 lg:left-auto lg:right-0
                max-h-[360px] w-[320px] max-w-[calc(100vw-32px)]
                overflow-y-auto
                rounded-lg border border-[#30394b]
                bg-[#191f2d] p-1.5
                shadow-[0_12px_35px_rgba(0,0,0,0.45)]
                animate-in fade-in slide-in-from-top-1 duration-150
              "
            >
              {/* All Scopes */}
              <button
                type="button"
                role="menuitem"
                onClick={() => selectScope("all")}
                className={`
                  flex w-full items-center justify-between
                  rounded-md px-3 py-2.5 text-left text-xs
                  transition-colors
                  ${
                    selectedScope === "all"
                      ? "bg-[#103c32] text-[#00e599]"
                      : "text-[#cbd5e1] hover:bg-[#252d3d] hover:text-white"
                  }
                `}
              >
                <span>All Scopes</span>
                {selectedScope === "all" && (
                  <Check className="h-4 w-4 text-[#00e599]" />
                )}
              </button>

              <div className="my-1 border-t border-[#30394b]" />

              {/* Projects and repositories */}
              {projects.map((project) => {
                const projectScope = `project:${project.id}`;
                const isProjectSelected =
                  selectedScope === projectScope;

                return (
                  <div key={project.id} className="py-1">
                    <div className="px-3 py-2">
                      <span className="text-[0.6875rem] font-semibold tracking-wide text-[#aeb9ca]">
                        {project.name}
                      </span>
                    </div>

                    {/* Entire project */}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => selectScope(projectScope)}
                      className={`
                        flex w-full items-center justify-between
                        rounded-md py-2 pl-5 pr-3 text-left text-xs
                        transition-colors
                        ${
                          isProjectSelected
                            ? "bg-[#103c32] text-[#00e599]"
                            : "text-[#cbd5e1] hover:bg-[#252d3d] hover:text-white"
                        }
                      `}
                    >
                      <span>Entire project</span>
                      {isProjectSelected && (
                        <Check className="h-4 w-4 text-[#00e599]" />
                      )}
                    </button>

                    {/* Repositories */}
                    {(project.repositories ?? []).map((repo) => {
                      const repoScope = `repository:${repo.id}`;
                      const isSelected = selectedScope === repoScope;

                      return (
                        <button
                          key={repo.id}
                          type="button"
                          role="menuitem"
                          onClick={() => selectScope(repoScope)}
                          title={repo.full_name}
                          className={`
                            flex w-full min-w-0 items-center gap-2
                            rounded-md py-2 pl-5 pr-3 text-left
                            text-xs transition-colors
                            ${
                              isSelected
                                ? "bg-[#103c32] text-[#00e599]"
                                : "text-[#8998ad] hover:bg-[#252d3d] hover:text-[#e2e5ef]"
                            }
                          `}
                        >
                          <GitBranch className="h-3.5 w-3.5 shrink-0" />

                          <span className="min-w-0 flex-1 truncate">
                            {repo.full_name}
                          </span>

                          {isSelected && (
                            <Check className="h-4 w-4 shrink-0 text-[#00e599]" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
