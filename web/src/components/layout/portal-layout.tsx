"use client";

import { useState, useEffect } from "react";
import { usePathname } from "next/navigation";
import { Sidebar } from "@/components/layout/sidebar";
import { PortalHeader } from "@/components/layout/portal-header";
import { ShellStateProvider } from "@/components/layout/shell-context";
import { cn } from "@/lib/utils";

interface PortalLayoutProps {
  children: React.ReactNode;
}

export function PortalLayout({ children }: PortalLayoutProps) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [isTablet, setIsTablet] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // Use matchMedia so virtual keyboard resizes don't force-collapse the tablet sidebar
  // and tablet range (768px - 1023px) aligns cleanly with Tailwind's `lg:` (1024px).
  useEffect(() => {
    const mobileMq = window.matchMedia("(max-width: 767px)");
    const tabletMq = window.matchMedia(
      "(min-width: 768px) and (max-width: 1023px)",
    );

    function syncBreakpoints() {
      const mobile = mobileMq.matches;
      const tablet = tabletMq.matches;

      setIsMobile(mobile);
      setIsTablet(tablet);
      setSidebarCollapsed(tablet);
      if (!mobile) {
        setMobileOpen(false);
      }
    }

    syncBreakpoints();
    mobileMq.addEventListener("change", syncBreakpoints);
    tabletMq.addEventListener("change", syncBreakpoints);
    return () => {
      mobileMq.removeEventListener("change", syncBreakpoints);
      tabletMq.removeEventListener("change", syncBreakpoints);
    };
  }, []);

  // Auto-close mobile drawer whenever navigation completes.
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  return (
    <ShellStateProvider>
      <div
        className={cn(
          "flex h-dvh w-full overflow-hidden",
          isTablet
            ? "bg-[#0a0d14] text-[#f0f4f8]"
            : "bg-[#0f131d] text-[#e2e8f0]",
        )}
      >
        {/* Accessibility: Skip to Main Content Link */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-[6px] focus:bg-[#00e599] focus:px-4 focus:py-2 focus:text-xs focus:font-bold focus:text-[#0f131d] focus:shadow-lg focus:outline-none"
        >
          Skip to main content
        </a>

        {/* Left Persistent Sidebar (Desktop 13.5rem, Tablet 72px/240px, Mobile drawer) */}
        <Sidebar
          mobileOpen={mobileOpen}
          isMobile={isMobile}
          onMobileClose={() => setMobileOpen(false)}
          collapsed={sidebarCollapsed}
          isTablet={isTablet}
          onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
        />

        {/* Main Area: Top Bar + Page Content */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PortalHeader
            mobileOpen={mobileOpen}
            onMobileMenuToggle={() => setMobileOpen((prev) => !prev)}
            isTabletCollapsed={sidebarCollapsed}
            isTablet={isTablet}
          />

          {/* Main Workspace Canvas (Figma 325:2861: bg-[#0f131d], Tablet 338:12871: bg-[#0a0d14]) */}
          <main
            id="main-content"
            tabIndex={-1}
            role="main"
            className={cn(
              "relative z-0 min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden outline-none focus:outline-none manta-scrollbar",
              isTablet ? "bg-[#0a0d14]" : "bg-[#0f131d]",
            )}
          >
            <div className="mx-auto min-h-full w-full max-w-[100rem] 3xl:max-w-[115rem] 4xl:max-w-[125rem]">
              {children}
            </div>
          </main>
        </div>
      </div>
    </ShellStateProvider>
  );
}
