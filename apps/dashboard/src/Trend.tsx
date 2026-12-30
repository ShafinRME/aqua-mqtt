import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import type { History, Limit, Minutes } from "./api.ts";
import { clock, type MetricInfo } from "./metrics.ts";

const HEIGHT = 168;
const LEFT = 48;
const RIGHT = 12;
const TOP = 16;
const BOTTOM = 26;

function niceStep(rough: number): number {
  const power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map((n) => n * power).find((step) => step >= rough)!;
}
function ticksBetween(low: number, high: number, step: number): number[] {
  const first = Math.ceil(low / step);
  return Array.from({ length: Math.max(0, Math.floor(high / step) - first + 1) }, (_, i) => (first + i) * step);
}

export interface TrendProps {
  metric: MetricInfo;
  history: History;
  limit: Limit | undefined;
  minutes: Minutes;
  now: number;
  /** Time under the pointer. All charts share it, so one moment can be compared. */
  cursor: number | null;
  onCursor: (time: number | null) => void;
}

export function Trend({ metric, history, limit, minutes, now, cursor, onCursor }: TrendProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const clip = useId();
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const { key, name, unit, digits, minSpan } = metric;
  const points = history.points.flatMap((p) => (p[key] ? [{ time: Date.parse(p.at), value: p[key] }] : []));
  const start = now - minutes * 60_000;

  let low = Math.min(...points.map((p) => p.value[0]));
  let high = Math.max(...points.map((p) => p.value[2]));
  const padding = Math.max((minSpan - (high - low)) / 2, (high - low) * 0.08);
  low -= padding;
  high += padding;
  // Show a limit when the values are near it.
  const near = (high - low) * 0.8;
  const limits = [
    { value: limit?.low ?? null, label: "Low limit" },
    { value: limit?.high ?? null, label: "High limit" },
  ].filter((l): l is { value: number; label: string } => l.value !== null && l.value > low - near && l.value < high + near);
  for (const { value } of limits) {
    low = Math.min(low, value - minSpan * 0.15);
    high = Math.max(high, value + minSpan * 0.15);
  }

  const plotWidth = Math.max(0, width - LEFT - RIGHT);
  const plotHeight = HEIGHT - TOP - BOTTOM;
  const x = (time: number) => LEFT + ((time - start) / (now - start)) * plotWidth;
  const y = (value: number) => TOP + ((high - value) / (high - low)) * plotHeight;

  // Missing data leaves a gap; a line across it would invent values.
  const gap = Math.max(60_000, history.stepSeconds * 2500);
  const runs: (typeof points)[] = [];
  for (const point of points) {
    const run = runs.at(-1);
    if (run && point.time - run.at(-1)!.time <= gap) run.push(point);
    else runs.push([point]);
  }
  const at = (time: number, value: number) => `${x(time).toFixed(1)},${y(value).toFixed(1)}`;
  const line = runs.map((run) => {
    const path = run.map((p) => at(p.time, p.value[1])).join("L");
    return `M${path}${run.length === 1 ? "h0.01" : ""}`; // a single point becomes a dot
  }).join("");
  const spread = runs.map((run) =>
    `M${run.map((p) => at(p.time, p.value[2])).join("L")}L${[...run].reverse().map((p) => at(p.time, p.value[0])).join("L")}Z`).join("");

  const active = cursor === null ? undefined : points.reduce<(typeof points)[number] | undefined>(
    (best, p) => (Math.abs(p.time - cursor) < Math.abs((best?.time ?? Infinity) - cursor) ? p : best), undefined);
  const shown = active && Math.abs(active.time - cursor!) <= gap ? active : undefined;

  const pointAt = (clientX: number) => {
    const left = box.current!.getBoundingClientRect().left;
    const time = start + ((clientX - left - LEFT) / plotWidth) * (now - start);
    onCursor(Math.min(now, Math.max(start, time)));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") return onCursor(null);
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = shown ? points.indexOf(shown) + (event.key === "ArrowLeft" ? -1 : 1) : points.length - 1;
    const next = points[Math.min(points.length - 1, Math.max(0, index))];
    if (next) onCursor(next.time);
  };

  const timeStep = { 15: 5, 60: 15, 360: 60, 1440: 240 }[minutes] * 60_000 * (plotWidth < 420 ? 2 : 1);
  const offset = new Date(now).getTimezoneOffset() * 60_000; // puts the marks on round local times
  const times = ticksBetween(start - offset, now - offset, timeStep).map((t) => t + offset);
  const valueStep = niceStep((high - low) / 4);
  const tickDigits = Math.max(0, -Math.floor(Math.log10(valueStep))); // 0.05 needs two
  const format = (value: number) => value.toFixed(digits);
  const withUnit = (value: number) => `${format(value)}${unit && ` ${unit}`}`;
  const tooltipLeft = shown ? Math.min(Math.max(x(shown.time), LEFT + 70), width - 80) : 0;

  return (
    <figure className="trend">
      <figcaption>{name}{unit && <span className="unit"> {unit}</span>}</figcaption>
      <div
        ref={box}
        className="plot"
        tabIndex={0}
        role="group"
        aria-label={`${name} chart. Use the left and right arrow keys to read values.`}
        onPointerMove={(e) => pointAt(e.clientX)}
        onPointerDown={(e) => pointAt(e.clientX)}
        onPointerLeave={() => onCursor(null)}
        onKeyDown={onKey}
        onBlur={() => onCursor(null)}
      >
        {points.length === 0 && <p className="no-data">No readings in this period.</p>}
        {points.length > 0 && width > 0 && (
          <svg width={width} height={HEIGHT} aria-hidden="true">
            <defs>
              <clipPath id={clip}>
                <rect x={LEFT} y={TOP} width={plotWidth} height={plotHeight} />
              </clipPath>
              {/* Only the parts outside the limits */}
              <clipPath id={`${clip}-out`}>
                {limit?.high != null && <rect x={LEFT} y={TOP} width={plotWidth} height={Math.max(0, y(limit.high) - TOP)} />}
                {limit?.low != null && (
                  <rect x={LEFT} y={Math.max(TOP, y(limit.low))} width={plotWidth} height={Math.max(0, TOP + plotHeight - Math.max(TOP, y(limit.low)))} />
                )}
              </clipPath>
            </defs>
            {ticksBetween(low, high, valueStep).map((value) => (
              <g key={value}>
                <line className="grid" x1={LEFT} x2={width - RIGHT} y1={y(value)} y2={y(value)} />
                <text x={LEFT - 8} y={y(value)} dy="0.35em" textAnchor="end">{value.toFixed(tickDigits)}</text>
              </g>
            ))}
            {times.map((time) => (
              <text key={time} x={x(time)} y={HEIGHT - 6} textAnchor={x(time) > width - 30 ? "end" : "middle"}>{clock(time)}</text>
            ))}
            <g clipPath={`url(#${clip})`}>
              <path className="spread" d={spread} />
              <path className="line" d={line} />
            </g>
            <path className="line out" d={line} clipPath={`url(#${clip}-out)`} />
            {limits.map(({ value, label }) => (
              <g key={label}>
                <line className="limit" x1={LEFT} x2={width - RIGHT} y1={y(value)} y2={y(value)} />
                <text className="limit-label" x={LEFT + 6} y={y(value) + (label === "Low limit" && y(value) + 16 < TOP + plotHeight ? 14 : -7)}>{label} {format(value)}</text>
              </g>
            ))}
            {shown && (
              <g>
                <line className="cursor" x1={x(shown.time)} x2={x(shown.time)} y1={TOP} y2={TOP + plotHeight} />
                <circle className="marker" cx={x(shown.time)} cy={y(shown.value[1])} r="4.5" />
              </g>
            )}
          </svg>
        )}
        {shown && (
          <div className="tooltip" style={{ left: tooltipLeft }} role="status">
            <strong>{withUnit(shown.value[1])}</strong> at {clock(shown.time, history.stepSeconds < 60)}
            {format(shown.value[0]) !== format(shown.value[2]) && (
              <div>{format(shown.value[0])} to {format(shown.value[2])}</div>
            )}
          </div>
        )}
      </div>
    </figure>
  );
}
