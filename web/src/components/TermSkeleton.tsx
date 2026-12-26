interface TermSkeletonProps {
  lines?: number;
  className?: string;
}

const WIDTHS = ['62%', '84%', '48%', '76%', '55%', '71%', '43%', '68%', '59%', '79%'];

export function TermSkeleton({ lines = 5, className = '' }: TermSkeletonProps) {
  return (
    <div
      aria-busy="true"
      className={`overflow-hidden flex flex-col justify-start gap-2.5 ${className}`}
      style={{ background: 'var(--term-bg)' }}
    >
      {Array.from({ length: lines }).map((_, i) => (
        <span
          key={i}
          className="skel-term block h-3 shrink-0"
          style={{ width: WIDTHS[i % WIDTHS.length] }}
        />
      ))}
    </div>
  );
}
