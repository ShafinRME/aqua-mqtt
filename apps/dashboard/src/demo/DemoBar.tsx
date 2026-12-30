// Used only in the online demo (`pnpm run demo:build`). Connects the dashboard to the
// server inside the browser and shows what the visitor can try.
import { useState } from "react";
import "./demo.css";
import { DemoServer, type Problem } from "./server.ts";

const server = new DemoServer();

window.fetch = async (input, options) => {
  const url = new URL(String(input), location.origin);
  const body = options?.body ? JSON.parse(String(options.body)) : undefined;
  const answer = server.answer(options?.method ?? "GET", url.pathname.replace("/api/", ""), url.searchParams, body);
  return answer === undefined
    ? Response.json({ error: "This is not part of the demo." }, { status: 404 })
    : Response.json(answer);
};

/** Stands in for the live connection to the real backend. */
class DemoEventSource extends EventTarget {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly close = server.listen((type, data) => this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })));
  constructor() {
    super();
    setTimeout(() => this.onopen?.());
  }
}
window.EventSource = DemoEventSource as unknown as typeof EventSource;

const PROBLEMS: { key: Problem; label: string }[] = [
  { key: "acid", label: "Acid water in sim-well-02" },
  { key: "phase-loss", label: "Dead phase at meter-01" },
  { key: "connection", label: "Cut the connection of esp32-well-01" },
];

export function DemoBar() {
  const [active, setActive] = useState<ReadonlySet<Problem>>(new Set());
  const toggle = (problem: Problem) => {
    const on = !active.has(problem);
    server.setProblem(problem, on);
    setActive((old) => new Set(on ? [...old, problem] : [...old].filter((p) => p !== problem)));
  };
  return (
    <aside className="demo-bar" aria-label="About this demo">
      <p>
        <strong>Demo with invented data.</strong> Everything runs in your browser; no real device or server is connected.{" "}
        <a href="https://github.com/ShafinRME/aqua-mqtt">See the real system's code</a>
      </p>
      <div className="demo-problems" role="group" aria-label="Cause a problem">
        <span>Cause a problem:</span>
        {PROBLEMS.map(({ key, label }) => (
          <button key={key} type="button" aria-pressed={active.has(key)} onClick={() => toggle(key)}>{label}</button>
        ))}
      </div>
      {active.size > 0 && <p role="status">An alarm needs 3 bad readings, so it starts after about 15 seconds. A lost connection takes 30 seconds.</p>}
    </aside>
  );
}
