export function ScopePageHeader() {
  return (
    <header className="flex flex-col gap-[6px]">
      <p className="font-mono text-[11px] font-medium uppercase leading-[16px] tracking-[1px] text-[#8b949e]">
        Engineering <span className="px-[4px]">/</span>{" "}
        <span className="text-[#00e599]">Scope Creep</span>
      </p>
      <div className="flex flex-col gap-[4px]">
        <h1 className="text-[24px] font-semibold leading-[32px] tracking-[-0.3px] text-[#e6edf3]">
          Scope Creep Analysis
        </h1>
        <p className="text-[14px] leading-[20px] text-[#8b949e]">
          Review changes to Jira acceptance criteria and identify potential
          scope expansion during active sprints.
        </p>
      </div>
    </header>
  );
}
