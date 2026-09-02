import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ago, api, ApiError, isMerchantKey, merchantApi, money, signed, token, when } from "./api";

type Route = { page: string; id?: string };
const parse = (): Route => {
  const [page = "overview", id] = location.hash.replace(/^#\/?/, "").split("/");
  return { page: page || "overview", id };
};
const NAV: Array<[string, string]> = [
  ["overview", "Overview"],
  ["payments", "Payments"],
  ["deliveries", "Webhook deliveries"],
  ["reconciliation", "Reconciliation"],
  ["merchants", "Merchants and keys"],
];

function useData<T>(path: string | null, refreshMs = 0) {
  const [state, setState] = useState<{ data?: T; error?: ApiError | Error; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>("GET", path).then(
      (data) => live && setState({ data, loading: false }),
      (error) => live && setState({ error, loading: false }),
    );
    return () => {
      live = false;
    };
  }, [path, tick]);
  useEffect(() => {
    if (!refreshMs) return;
    const t = setInterval(() => setTick((n) => n + 1), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);
  return { ...state, reload: useCallback(() => setTick((n) => n + 1), []) };
}

function Status({ s }: { s: string }) {
  return <span className={`badge badge--${s}`}>{s}</span>;
}
function Err({ e }: { e?: Error }) {
  if (!e) return null;
  return (
    <p className="err" role="alert">
      {e.message}
      {e instanceof ApiError && e.requestId ? <span className="mono"> request {e.requestId}</span> : null}
    </p>
  );
}
function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

// ---------------------------------------------------------------------------------------------

function Overview() {
  const { data, error, loading } = useData<any>("/overview", 5000);
  if (loading) return <p className="muted">Loading…</p>;
  if (error || !data) return <Err e={error} />;
  const inv = data.invariants;
  const dl = data.deliveries as Record<string, number>;
  const rec = data.last_reconciliation;
  const actions: string[] = [];
  if (dl.dead) actions.push(`${dl.dead} dead-lettered deliveries: open Webhook deliveries and replay`);
  if (rec && rec.mismatched > 0) actions.push(`${rec.mismatched} reconciliation mismatches in run ${rec.id}`);
  if (!inv.ok) actions.push("an invariant is violated: see below");
  if (!rec) actions.push("no reconciliation run yet: run one");
  return (
    <>
      <h1>Overview</h1>
      <div className="cards">
        <div className={`card ${inv.ok ? "card--ok" : "card--bad"}`}>
          <span className="card__label">Invariant checker</span>
          <b>{inv.ok ? "All hold" : `${inv.violations.length} violated`}</b>
          <span className="muted">{inv.stats.ledger_transactions} transactions, {inv.stats.ledger_entries} entries, sum {inv.stats.ledger_sum}</span>
        </div>
        <div className="card">
          <span className="card__label">Payments</span>
          <b className="num">{Object.values<any>(data.payments).reduce((n, p) => n + p.count, 0)}</b>
          <span className="muted">{Object.entries<any>(data.payments).map(([k, v]) => `${v.count} ${k}`).join(", ") || "none yet"}</span>
        </div>
        <div className="card">
          <span className="card__label">Webhook backlog</span>
          <b className="num">{dl.pending + dl.delivering + dl.retrying}</b>
          <span className="muted">{Object.entries(dl).map(([k, v]) => `${v} ${k}`).join(", ")}</span>
        </div>
        <div className="card">
          <span className="card__label">Last reconciliation</span>
          <b>{rec ? (rec.mismatched === 0 ? "No mismatches" : `${rec.mismatched} mismatches`) : "never run"}</b>
          <span className="muted">{rec ? `run ${rec.id}, ${rec.matched} matched, ${ago(rec.finished_at)}` : "—"}</span>
        </div>
      </div>
      <h2>Next action</h2>
      {actions.length ? <ul className="actions">{actions.map((a) => <li key={a}>{a}</li>)}</ul> : <Empty>Nothing needs attention.</Empty>}
      {!inv.ok && <pre className="mono block">{JSON.stringify(inv.violations, null, 2)}</pre>}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

function Payments({ id }: { id?: string }) {
  const [status, setStatus] = useState("");
  const list = useData<{ data: any[] }>(id ? null : `/payments?limit=100${status ? `&status=${status}` : ""}`, 5000);
  if (id) return <PaymentDetail id={id} />;
  return (
    <>
      <div className="head">
        <h1>Payments</h1>
        <label className="filter">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">all</option>
            <option>pending</option>
            <option>succeeded</option>
            <option>failed</option>
          </select>
        </label>
      </div>
      <Err e={list.error} />
      {list.data && !list.data.data.length && <Empty>No payments. Run npm run seed.</Empty>}
      {list.data && list.data.data.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr><th>Payment</th><th>Merchant</th><th className="r">Amount</th><th>Status</th><th className="r">Refunded</th><th>Created</th></tr>
            </thead>
            <tbody>
              {list.data.data.map((p) => (
                <tr key={p.id}>
                  <td><a className="mono" href={`#/payments/${p.id}`}>{p.id}</a></td>
                  <td>{p.merchant_name}</td>
                  <td className="r num">{money(p.amount_minor, p.currency)}</td>
                  <td><Status s={p.status} />{p.failure_code ? <span className="muted"> {p.failure_code}</span> : null}</td>
                  <td className="r num">{p.refunded_minor ? money(p.refunded_minor, p.currency) : "—"}</td>
                  <td title={p.created_at}>{ago(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function PaymentDetail({ id }: { id: string }) {
  const { data: p, error, loading } = useData<any>(`/payments/${id}`, 5000);
  if (loading) return <p className="muted">Loading…</p>;
  if (error || !p) return <Err e={error} />;
  const txs = new Map<string, any[]>();
  for (const e of p.ledger_entries) txs.set(e.transaction_id, [...(txs.get(e.transaction_id) ?? []), e]);
  return (
    <>
      <p><a href="#/payments">All payments</a></p>
      <div className="head"><h1 className="mono">{p.id}</h1><Status s={p.status} /></div>
      <dl className="facts">
        <div><dt>Amount</dt><dd className="num">{money(p.amount_minor, p.currency)}</dd></div>
        <div><dt>Merchant</dt><dd>{p.merchant_name}</dd></div>
        <div><dt>Bank reference</dt><dd className="mono">{p.bank_ref ?? "—"}</dd></div>
        <div><dt>Request id</dt><dd className="mono">{p.request_id ?? "—"}</dd></div>
        <div><dt>Created</dt><dd>{when(p.created_at)}</dd></div>
        <div><dt>Failure</dt><dd>{p.failure_code ?? "—"}</dd></div>
      </dl>

      <h2>Ledger entries</h2>
      {txs.size === 0 ? <Empty>No ledger transaction: a {p.status} payment moves no money.</Empty> : [...txs.entries()].map(([tx, es]) => (
        <div className="scroll" key={tx}>
          <table>
            <caption>Transaction {tx} ({es[0].kind})</caption>
            <thead><tr><th>Account</th><th>Direction</th><th className="r">Amount (minor units)</th></tr></thead>
            <tbody>
              {es.map((e) => (
                <tr key={e.id}><td>{e.account_name} <span className="mono muted">{e.account_id}</span></td><td>{e.direction}</td><td className="r num">{signed(e.amount_minor)}</td></tr>
              ))}
              <tr className="sum"><td colSpan={2}>Sum</td><td className="r num">{signed(es.reduce((n, e) => n + e.amount_minor, 0))}</td></tr>
            </tbody>
          </table>
        </div>
      ))}

      {p.refunds.length > 0 && (
        <>
          <h2>Refunds</h2>
          <div className="scroll"><table>
            <thead><tr><th>Refund</th><th className="r">Amount</th><th>Status</th><th>Created</th></tr></thead>
            <tbody>{p.refunds.map((r: any) => <tr key={r.id}><td className="mono">{r.id}</td><td className="r num">{money(r.amount_minor, p.currency)}</td><td><Status s={r.status} /></td><td>{ago(r.created_at)}</td></tr>)}</tbody>
          </table></div>
        </>
      )}

      <h2>Events and deliveries</h2>
      {p.events.length === 0 ? <Empty>No events emitted.</Empty> : p.events.map((ev: any) => (
        <div className="scroll" key={ev.id}>
          <table>
            <caption><span className="mono">{ev.id}</span> <span className="muted">{String(ev.type).replace(/^mer_[a-z0-9]+\./, "")}</span></caption>
            <thead><tr><th>Endpoint</th><th>State</th><th className="r">Attempts</th><th>Last error</th></tr></thead>
            <tbody>
              {ev.deliveries.length === 0 && <tr><td colSpan={4} className="muted">No endpoint subscribed.</td></tr>}
              {ev.deliveries.map((d: any) => <tr key={d.id}><td className="mono">{d.endpoint_url}</td><td><Status s={d.state} /></td><td className="r num">{d.attempts}/{d.max_attempts}</td><td>{d.last_error ?? "—"}</td></tr>)}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

function Deliveries() {
  const [state, setState] = useState("");
  const { data, error, reload } = useData<{ data: any[]; stats: Record<string, number> }>(`/deliveries?limit=100${state ? `&state=${state}` : ""}`, 4000);
  const [msg, setMsg] = useState<string | null>(null);
  const replay = async (id: string) => {
    try {
      await api("POST", `/deliveries/${id}/replay`, {});
      setMsg(`Replay queued for ${id}`);
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <>
      <div className="head">
        <h1>Webhook deliveries</h1>
        <label className="filter">
          State
          <select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">all</option>
            {["pending", "delivering", "retrying", "delivered", "dead", "cancelled"].map((s) => <option key={s}>{s}</option>)}
          </select>
        </label>
      </div>
      {data && <p className="muted">{Object.entries(data.stats).map(([k, v]) => `${v} ${k}`).join(" · ")}</p>}
      {msg && <p role="status" className="note">{msg}</p>}
      <Err e={error} />
      {data && !data.data.length && <Empty>No deliveries in this state.</Empty>}
      {data && data.data.length > 0 && (
        <div className="scroll"><table>
          <thead><tr><th>Event</th><th>Endpoint</th><th>State</th><th className="r">Attempts</th><th>Next attempt</th><th>Last error</th><th></th></tr></thead>
          <tbody>
            {data.data.map((d) => (
              <tr key={d.id}>
                <td><span className="mono">{d.event_id}</span><br /><span className="muted">{String(d.event_type).replace(/^mer_[a-z0-9]+\./, "")}</span></td>
                <td className="mono">{d.endpoint_url}</td>
                <td><Status s={d.state} /></td>
                <td className="r num">{d.attempts}/{d.max_attempts}{d.replays ? <span className="muted"> ({d.replays} replays)</span> : null}</td>
                <td>{d.state === "retrying" ? when(d.next_attempt_at) : "—"}</td>
                <td>{d.last_error ?? "—"}</td>
                <td>{d.state === "dead" && <button onClick={() => replay(d.id)}>Replay</button>}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

function Reconciliation() {
  const runs = useData<{ data: any[] }>("/reconciliations", 0);
  const [runId, setRunId] = useState<string | null>(null);
  const latest = runId ?? runs.data?.data[0]?.id ?? null;
  const run = useData<any>(latest ? `/reconciliations/${latest}` : null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Error>();
  const start = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const r = await api<any>("POST", "/reconciliations", {});
      setRunId(r.run_id);
      runs.reload();
    } catch (e) {
      setErr(e as Error);
    } finally {
      setBusy(false);
    }
  };
  const report = run.data?.report;
  return (
    <>
      <div className="head"><h1>Reconciliation</h1><button onClick={start} disabled={busy}>{busy ? "Running…" : "Run reconciliation"}</button></div>
      <Err e={err ?? runs.error} />
      {runs.data && runs.data.data.length === 0 && <Empty>No runs yet. Run one to compare the ledger with the bank statement.</Empty>}
      {runs.data && runs.data.data.length > 0 && (
        <label className="filter">Run
          <select value={latest ?? ""} onChange={(e) => setRunId(e.target.value)}>
            {runs.data.data.map((r) => <option key={r.id} value={r.id}>#{r.id}, {when(r.started_at)}, {r.mismatched} mismatches</option>)}
          </select>
        </label>
      )}
      {report && (
        <>
          <div className="cards">
            {Object.entries<number>(report.counts).map(([k, v]) => (
              <div key={k} className={`card ${k !== "matched" && v > 0 ? "card--bad" : ""}`}><span className="card__label">{k.charAt(0).toUpperCase() + k.slice(1).replaceAll("_", " ")}</span><b className="num">{v}</b></div>
            ))}
          </div>
          <h2>Mismatches</h2>
          {report.mismatches.length === 0 ? <Empty>Every ledger movement matches a bank line.</Empty> : (
            <div className="scroll"><table>
              <thead><tr><th>Category</th><th>Bank reference</th><th>Record</th><th>Rail status</th><th className="r">Rail amount</th><th className="r">Bank amount</th><th className="r">Bank lines</th></tr></thead>
              <tbody>
                {report.mismatches.map((m: any, i: number) => (
                  <tr key={i}>
                    <td><span className="badge badge--failed">{m.category.replaceAll("_", " ")}</span></td>
                    <td className="mono">{m.bank_ref}</td>
                    <td>{m.id ? <a className="mono" href={m.object === "payment" ? `#/payments/${m.id}` : undefined}>{m.id}</a> : "none"}</td>
                    <td>{m.rail_status ?? "—"}</td>
                    <td className="r num">{m.rail_amount_minor ?? "—"}</td>
                    <td className="r num">{m.bank_amount_minor ?? "—"}</td>
                    <td className="r num">{m.bank_lines}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

function Merchants() {
  const { data, error, reload: reloadM } = useData<{ data: any[] }>("/merchants");
  const keys = useData<{ data: any[] }>("/keys");
  const [msg, setMsg] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const issue = async (merchantId: string) => {
    try {
      const k = await api<any>("POST", `/merchants/${merchantId}/keys`, { scopes: ["read", "write", "refund"], label: "console" });
      setFresh(k.key);
      setMsg(`New key for ${merchantId}. It is shown once; only its prefix and SHA-256 digest are stored.`);
      keys.reload();
      reloadM();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const revoke = async (id: string) => {
    try {
      await api("POST", `/keys/${id}/revoke`, {});
      setMsg("Key revoked. It stops working on the next request.");
      keys.reload();
      reloadM();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <>
      <h1>Merchants and keys</h1>
      <Err e={error ?? keys.error} />
      {msg && <p role="status" className="note">{msg}{fresh && <><br /><span className="mono">{fresh}</span></>}</p>}
      {data && (
        <div className="scroll"><table>
          <thead><tr><th>Merchant</th><th>Name</th><th className="r">Payments</th><th className="r">Active keys</th><th className="r">Quota used today</th><th className="r">Daily quota</th><th></th></tr></thead>
          <tbody>{data.data.map((m) => <tr key={m.id}><td className="mono">{m.id}</td><td>{m.name}</td><td className="r num">{m.payments}</td><td className="r num">{m.active_keys}</td><td className="r num">{m.quota_used_today}</td><td className="r num">{m.daily_quota}</td><td><button onClick={() => issue(m.id)}>New key</button></td></tr>)}</tbody>
        </table></div>
      )}
      <h2>API keys</h2>
      {keys.data && (
        <div className="scroll"><table>
          <thead><tr><th>Prefix</th><th>Merchant</th><th>Scopes</th><th className="r">Rate/s</th><th>Last used</th><th>State</th><th></th></tr></thead>
          <tbody>{keys.data.data.map((k) => (
            <tr key={k.id}><td className="mono">{k.prefix ?? k.key_prefix ?? k.id}</td><td className="mono">{k.merchant_id}</td><td>{(k.scopes ?? []).join(", ")}</td><td className="r num">{k.rate_per_sec}</td><td>{ago(k.last_used_at)}</td><td>{k.revoked_at ? <Status s="revoked" /> : <Status s="active" />}</td><td>{!k.revoked_at && <button onClick={() => revoke(k.id)}>Revoke</button>}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------

/** Merchant view: create and revoke the signed-in merchant's own API keys. */
const ALL_SCOPES = ["read", "write", "refund"] as const;
function MyKeys() {
  const keys = useData<{ data: any[] }>("/keys");
  const [scopes, setScopes] = useState<string[]>(["read"]);
  const [label, setLabel] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [err, setErr] = useState<Error>();
  const read = merchantApi;
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setErr(undefined);
      const k = await read<any>("POST", "/keys", { scopes, ...(label ? { label } : {}) });
      setFresh(k.key);
      setMsg("New key created. It is shown once; only its prefix and SHA-256 digest are stored.");
      setLabel("");
      keys.reload();
    } catch (x) {
      setErr(x as Error);
    }
  };
  const revoke = async (id: string) => {
    try {
      setErr(undefined);
      await read("POST", `/keys/${id}/revoke`, {});
      setFresh(null);
      setMsg("Key revoked. It stops working on the next request.");
      keys.reload();
    } catch (x) {
      setErr(x as Error);
    }
  };
  return (
    <>
      <h1>API keys</h1>
      <p className="muted">Simulation only. Keys act on this merchant's data and nothing else. A key can only create keys with scopes it already has.</p>
      <Err e={err ?? keys.error} />
      {msg && <p role="status" className="note">{msg}{fresh && <><br /><span className="mono">{fresh}</span></>}</p>}
      <form className="inline" onSubmit={create}>
        <fieldset><legend>New key</legend>
          {ALL_SCOPES.map((s) => (
            <label key={s}><input type="checkbox" checked={scopes.includes(s)} onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))} /> {s}</label>
          ))}
          <label>Label<input value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} /></label>
          <button type="submit" disabled={scopes.length === 0}>Create key</button>
        </fieldset>
      </form>
      {keys.data && (
        <div className="scroll"><table>
          <thead><tr><th>Prefix</th><th>Label</th><th>Scopes</th><th className="r">Rate/s</th><th>Last used</th><th>State</th><th></th></tr></thead>
          <tbody>{keys.data.data.map((k) => (
            <tr key={k.id}><td className="mono">{k.key_prefix}</td><td>{k.label ?? "—"}</td><td>{(k.scopes ?? []).join(", ")}</td><td className="r num">{k.rate_per_sec}</td><td>{ago(k.last_used_at)}</td><td>{k.revoked_at ? <Status s="revoked" /> : <Status s="active" />}</td><td>{!k.revoked_at && <button onClick={() => revoke(k.id)}>Revoke</button>}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [v, setV] = useState("");
  const [err, setErr] = useState<string>();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    token.set(v);
    try {
      if (isMerchantKey(v)) await merchantApi("GET", "/keys");
      else await api("GET", "/overview");
      onDone();
    } catch (x) {
      token.clear();
      setErr((x as Error).message);
    }
  };
  return (
    <main className="signin">
      <span className="brand"><i>R</i> Payments Rail</span>
      <h1>Console</h1>
      <p className="muted">Simulation only. No real money, cards or bank. Sign in with a merchant API key (prk_...) to manage your keys, or with the operator token the API was started with (ADMIN_TOKEN). It is kept in this tab's sessionStorage only.</p>
      <form onSubmit={submit}>
        <label>API key or operator token<input type="password" value={v} onChange={(e) => setV(e.target.value)} autoComplete="off" required /></label>
        <button type="submit">Sign in</button>
        {err && <p className="err" role="alert">{err}</p>}
      </form>
    </main>
  );
}

export function App() {
  const [route, setRoute] = useState(parse);
  const [authed, setAuthed] = useState(!!token.get());
  useEffect(() => {
    const f = () => setRoute(parse());
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  if (!authed) return <SignIn onDone={() => setAuthed(true)} />;
  const merchant = isMerchantKey(token.get());
  const page =
    route.page === "payments" ? <Payments id={route.id} /> :
    route.page === "deliveries" ? <Deliveries /> :
    route.page === "reconciliation" ? <Reconciliation /> :
    route.page === "merchants" ? <Merchants /> : <Overview />;
  const links: Array<[string, string]> = merchant ? [["keys", "API keys"]] : NAV;
  return (
    <div className="shell">
      <nav className="rail" aria-label="Console">
        <span className="brand"><i>R</i> Payments Rail</span>
        <span className="sim">Simulation</span>
        {links.map(([k, label]) => <a key={k} href={`#/${k}`} aria-current={route.page === k ? "page" : undefined}>{label}</a>)}
        <a className="out" href="#/" onClick={() => { token.clear(); setAuthed(false); }}>Sign out</a>
        <a className="out" href="/">Landing page</a>
      </nav>
      <main className="main">{merchant ? <MyKeys /> : page}</main>
    </div>
  );
}
