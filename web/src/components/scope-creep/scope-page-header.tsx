export function ScopePageHeader() {
  return (
    <header className="flex flex-col gap-[6px]">
      <p className="font-mono text-[0.6875rem] font-medium uppercase leading-[1rem] tracking-[1px] text-[#8b949e]">
        Engineering <span className="px-[4px]">/</span>{" "}
        <span className="text-[#00e599]">Scope Creep</span>
      </p>
      <div className="flex flex-col gap-[4px]">
        <h1 className="text-[1.5rem] font-semibold leading-[2rem] tracking-[-0.3px] text-[#e6edf3]">
          Scope Creep Analysis
        </h1>
        <p className="text-[0.875rem] leading-[1.25rem] text-[#8b949e]">
          Review changes to Jira acceptance criteria and identify potential
          scope expansion during active sprints.
        </p>
      </div>
    </header>
  );
}
