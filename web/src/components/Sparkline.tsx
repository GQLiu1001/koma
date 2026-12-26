interface SparklineProps {
  data: number[];
  maxVal?: number;
  accent?: boolean;
}

export function Sparkline({ data, maxVal = 100, accent = false }: SparklineProps) {
  const pts = data.length === 0 ? [0, 0] : data.length === 1 ? [data[0], data[0]] : data;
  const w = 180;
  const h = 48;
  const padY = 4;
  const hi = Math.max(maxVal, ...pts, 1);
  const step = w / (pts.length - 1);

  const coords = pts.map((v, i) => [
    i * step,
    h - padY - (Math.min(v, hi) / hi) * (h - padY * 2),
  ]);
  const line = coords
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`)
    .join(' ');
  const area = `${line} L${w},${h} L0,${h} Z`;
  const last = coords[coords.length - 1];
  const stroke = accent ? 'var(--accent)' : 'var(--ink)';

  return (
    <svg className="w-full h-12" viewBox="0 0 180 48" preserveAspectRatio="none">
      <path d={area} fill={stroke} fillOpacity="0.10" />
      <path d={line} fill="none" stroke={stroke} strokeWidth="1.9" strokeLinejoin="round" strokeLinecap="round" />
      {data.length > 0 && <circle cx={last[0]} cy={last[1]} r="2.8" fill="var(--accent)" />}
    </svg>
  );
}
