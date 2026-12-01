import { Link } from "react-router-dom";
import {
  scopedPath, stretchPlaces, stretchFacts,
} from "../../utils/serviceScope";
import { capacityStatus } from "./definitions";

/**
 * Shared inspector building blocks. Every route-wide figure on Overview,
 * Demand Hotspots and Stop Zones is rendered through these, from the same
 * service-summary response, so the wording, units and empty states match.
 */

/** Load factor with its capacity status as TEXT, not colour alone. */
export function LoadValue({ pct, digits = 0 }) {
  if (pct == null) return <span className="rs-muted">No observations</span>;
  const st = capacityStatus(pct);
  return (
    <span className="rs-load">
      <span className="rs-load-dot" style={{ background: st.fill }} aria-hidden="true" />
      <span style={{ color: st.on }}>{Number(pct).toFixed(digits)}%</span>
      <span className="rs-load-label">{st.label.toLowerCase()}</span>
    </span>
  );
}

const TONE_WORD = { attention: "Needs attention", watch: "Watch", info: "Note" };

export function AttentionList({ items, emptyText, scope }) {
  if (!items || items.length === 0) {
    return <p className="rs-attn-empty">{emptyText ?? "Nothing in this selection stands out from the evidence available."}</p>;
  }
  return (
    <ul className="rs-attn">
      {items.map((it, i) => (
        <li key={i} className={`rs-attn-item rs-attn-item--${it.tone}`}>
          <div className="rs-attn-head">
            <span className="rs-attn-tag">{TONE_WORD[it.tone]}</span>
            <h3 className="rs-attn-title">{it.title}</h3>
          </div>
          <p className="rs-attn-body">{it.body}</p>
          {it.where !== undefined && (
            it.where === null ? <p className="rs-attn-scope">Finding where on the route…</p>
              : it.where.length === 0
                ? <p className="rs-attn-scope">No single stretch of road averaged above the seats: the load was spread along the route.</p>
                : (
                  <ul className="rs-where" aria-label="Where on the route">
                    {it.where.map((s) => (
                      <li key={`${s.start_m}-${s.end_m}`}>
                        <b>{stretchPlaces(s)}</b><span>{stretchFacts(s)}</span>
                      </li>
                    ))}
                  </ul>
                )
          )}
          {it.scope && <p className="rs-attn-scope">Based on: {it.scope}</p>}
          <p className="rs-attn-action"><b>Possible follow-up:</b> {it.action}</p>
          {it.link && (
            <Link className="rs-attn-link" to={it.link.scoped && scope ? scopedPath(it.link.to, scope) : it.link.to}>
              {it.link.label} →
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}
