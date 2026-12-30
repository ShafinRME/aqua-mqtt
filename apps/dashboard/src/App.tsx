import type { DeviceKind, Telemetry } from "@aqua/contracts";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { type Alarm, api, ApiError, type Device, type History, type Limit, type Minutes, RANGES, type Session } from "./api.ts";
import { Alarms } from "./Alarms.tsx";
import { DevicePanel } from "./DevicePanel.tsx";
import { clock, type MetricInfo, METRICS } from "./metrics.ts";
import { Trend } from "./Trend.tsx";
import { DeviceList } from "./Wells.tsx";

const REFRESH_MS = 10_000;

/** The page is in the address, so Back, reload and bookmarks work. */
function usePage(): "wells" | "alarms" {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  return hash === "#alarms" ? "alarms" : "wells";
}

export function App() {
  const [session, setSession] = useState<Session | null>();
  const [problem, setProblem] = useState("");
  const load = useCallback(() => {
    setProblem("");
    api.session().then(setSession, (error: ApiError) => {
      setSession(null);
      if (error.status !== 401) setProblem(error.message);
    });
  }, []);
  useEffect(load, [load]);

  if (session === undefined) return null;
  if (session === null) return <Login problem={problem} onDone={load} />;
  return <Dashboard session={session} onSignedOut={() => setSession(null)} />;
}

function Login({ problem, onDone }: { problem: string; onDone: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await api.login(String(form.get("username")), String(form.get("password")));
      onDone();
    } catch (e) {
      setError((e as ApiError).message);
      setBusy(false);
    }
  };
  return (
    <main className="login">
      <h1>AquaMQTT</h1>
      <p>Sign in to see the wells.</p>
      <form onSubmit={submit}>
        <label htmlFor="username">Username</label>
        <input id="username" name="username" autoComplete="username" autoCapitalize="none" required autoFocus />
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
        <p className="form-error" role="alert">{error || problem}</p>
        <button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </main>
  );
}

function Dashboard({ session, onSignedOut }: { session: Session; onSignedOut: () => void }) {
  const [devices, setDevices] = useState<Device[]>();
  const [alarms, setAlarms] = useState<Alarm[]>([]);
  const [limits, setLimits] = useState<Limit[]>([]);
  const [live, setLive] = useState(false);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<string>();
  const [now, setNow] = useState(Date.now);
  const [changes, setChanges] = useState(0);
  const page = usePage();

  const failed = useCallback((e: ApiError) => {
    if (e.status === 401) onSignedOut();
    else setError(e.message);
  }, [onSignedOut]);

  const refresh = useCallback(async () => {
    try {
      const [d, a, l] = await Promise.all([api.devices(), api.alarms(), api.limits()]);
      setDevices(d);
      setAlarms(a);
      setLimits(l);
      setError("");
    } catch (e) {
      failed(e as ApiError);
    }
  }, [failed]);

  useEffect(() => {
    const source = new EventSource("/api/live");
    // Load everything again after each connection, in case we missed something.
    source.onopen = () => { setLive(true); void refresh(); };
    source.onerror = () => { setLive(false); void refresh(); };
    source.addEventListener("reading", (event) => {
      const { deviceId, ts, metrics } = JSON.parse(event.data) as Telemetry;
      setDevices((list) => {
        if (!list?.some((d) => d.deviceId === deviceId && d.kind)) void refresh(); // a new device
        return list?.map((d) => d.deviceId === deviceId
          ? { ...d, silent: false, lastSeenAt: new Date().toISOString(), latestReading: { ...metrics, measuredAt: ts } }
          : d);
      });
    });
    for (const type of ["alarm", "status", "command"]) {
      source.addEventListener(type, () => { setChanges((n) => n + 1); void refresh(); });
    }
    const refreshTimer = setInterval(() => void refresh(), REFRESH_MS);
    const clockTimer = setInterval(() => setNow(Date.now()), 1000);
    return () => { source.close(); clearInterval(refreshTimer); clearInterval(clockTimer); };
  }, [refresh]);

  const signOut = () => api.logout().then(onSignedOut, failed);
  const selected = devices?.find((d) => d.deviceId === chosen) ?? devices?.[0];
  const wells = devices?.filter((d) => d.kind !== "energy");
  const meters = devices?.filter((d) => d.kind === "energy") ?? [];
  const listProps = { alarms, limits, now, selected: selected?.deviceId, onSelect: setChosen };
  const unseen = alarms.filter((a) => !a.acknowledgedAt).length;

  return (
    <>
      <header>
        <h1>AquaMQTT</h1>
        <span className="site">{session.site}</span>
        <nav aria-label="Pages">
          <a href="#wells" aria-current={page === "wells" ? "page" : undefined}>Wells</a>
          <a href="#alarms" aria-current={page === "alarms" ? "page" : undefined}>
            Alarms{alarms.length > 0 && <span className={unseen ? "count unseen" : "count"}>{alarms.length}</span>}
          </a>
        </nav>
        <span className={live ? "link-state" : "link-state broken"}>{live ? "Live" : "Reconnecting…"}</span>
        <span className="user">{session.username}</span>
        <button type="button" onClick={signOut}>Sign out</button>
      </header>
      <main>
        {error && <p className="banner" role="alert">{error} The values below may be old.</p>}
        {page === "alarms" && <Alarms {...{ session, now }} active={alarms} onChanged={() => void refresh()} onError={failed} />}
        {page === "wells" && <><section aria-labelledby="wells-title">
          <div className="section-head">
            <h2 id="wells-title">Wells</h2>
            {devices && alarms.length === 0 && <p className="quiet">No active alarms</p>}
          </div>
          {devices?.length === 0 && <p>No device has connected yet. Start one with <code>pnpm run simulate</code>.</p>}
          {wells && wells.length > 0 && <DeviceList devices={wells} {...listProps} />}
        </section>
        {meters.length > 0 && (
          <section className="meters" aria-labelledby="meters-title">
            <h2 id="meters-title">Energy meters</h2>
            <DeviceList devices={meters} {...listProps} />
          </section>
        )}
        {selected && (
          <section className="selected-well" aria-labelledby="selected-title">
            <h2 id="selected-title">{selected.deviceId}</h2>
            <DevicePanel key={selected.deviceId} device={selected} {...{ session, changes, now }} onError={failed} />
            <Trends deviceId={selected.deviceId} kind={selected.kind ?? "water"} limits={limits} onError={failed} />
          </section>
        )}</>}
      </main>
    </>
  );
}

function Trends({ deviceId, kind, limits, onError }: { deviceId: string; kind: DeviceKind; limits: Limit[]; onError: (e: ApiError) => void }) {
  const [minutes, setMinutes] = useState<Minutes>(15);
  const [asTable, setAsTable] = useState(false);
  const [latest, setLatest] = useState<{ deviceId: string; history: History; minutes: Minutes; now: number }>();
  const [cursor, setCursor] = useState<number | null>(null);

  useEffect(() => {
    let current = true;
    const load = () => api.history(deviceId, minutes).then(
      (history) => { if (current) setLatest({ deviceId, history, minutes, now: Date.now() - history.lateSeconds * 1000 }); },
      (e: ApiError) => { if (current) onError(e); },
    );
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => { current = false; clearInterval(timer); };
  }, [deviceId, minutes, onError]);
  const loaded = latest?.deviceId === deviceId ? latest : undefined; // never show another well's data

  return (
    <section className="trends" aria-labelledby="trends-title">
      <div className="section-head">
        <h3 id="trends-title">Charts</h3>
        <div className="choices" role="group" aria-label="Period">
          {RANGES.map((range) => (
            <button key={range.minutes} type="button" aria-pressed={range.minutes === minutes} onClick={() => setMinutes(range.minutes)}>
              {range.label}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => setAsTable(!asTable)}>{asTable ? "Show charts" : "Show table"}</button>
      </div>
      {loaded && loaded.history.lateSeconds > 0 && (
        <p className="note">
          Readings arrive {Math.max(1, Math.round(loaded.history.lateSeconds / 60))} min late, so the times below are behind the real time.
          The device clock is slow, or it is still sending stored readings.
        </p>
      )}
      {loaded && !asTable && METRICS[kind].map((metric) => (
        <Trend key={metric.key} metric={metric} history={loaded.history} minutes={loaded.minutes} now={loaded.now} limit={limits.find((l) => l.metric === metric.key)} cursor={cursor} onCursor={setCursor} />
      ))}
      {loaded && asTable && <HistoryTable history={loaded.history} metrics={METRICS[kind]} />}
    </section>
  );
}

function HistoryTable({ history, metrics }: { history: History; metrics: MetricInfo[] }) {
  if (history.points.length === 0) return <p>No readings in this period.</p>;
  return (
    <div className="table-box" tabIndex={0} role="region" aria-label="Average values">
      <table>
        <thead>
          <tr><th scope="col">Time</th>{metrics.map((m) => <th key={m.key} scope="col">{m.name}{m.unit && ` (${m.unit})`}</th>)}</tr>
        </thead>
        <tbody>
          {[...history.points].reverse().map((point) => (
            <tr key={point.at}>
              <th scope="row">{clock(point.at, history.stepSeconds < 60)}</th>
              {metrics.map((m) => <td key={m.key}>{point[m.key]?.[1].toFixed(m.digits) ?? "No value"}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
