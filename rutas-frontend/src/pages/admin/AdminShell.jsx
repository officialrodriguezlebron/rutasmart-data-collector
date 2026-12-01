import { NavLink, Outlet, useNavigate, useLocation } from "react-router-dom";
import { authService } from "../../services/authService";
import "../AdminDashboard.css";
import "../../components/admin/adminUi.css";

/**
 * Admin shell and sidebar for the franchise inspector.
 *
 * Six destinations in two groups. The research pages (Analytics Engine,
 * Research Summary, Pipeline Inspector, Sensitivity, Route Overlap,
 * Evaluation, Time Period Analysis, Demand and Load Factor, Zone
 * Management) were consolidated into these pages; their old URLs redirect
 * (see App.jsx and utils/serviceScope.legacyRedirect).
 *
 * Links carry the current date and direction (?date / ?from / ?to / ?dir),
 * so moving between Overview, Demand Hotspots, Trips and Stop Zones keeps
 * the same selection.
 */

const NAV_OPERATIONS = [
  { to: "/admin/overview",   label: "Overview"        },
  { to: "/admin/map",        label: "Demand Hotspots" },
  { to: "/admin/trips",      label: "Trips"           },
  { to: "/admin/stop-zones", label: "Stop Zones"      },
];

const NAV_MANAGEMENT = [
  { to: "/admin/conductors", label: "Conductors"  },
  { to: "/admin/export",     label: "Export Data" },
];

const SCOPE_KEYS = ["date", "from", "to", "dir"];

export default function AdminShell() {
  const navigate = useNavigate();
  const location = useLocation();
  // Admin sessions are shown under one neutral name, never a person's name
  // (the backend issues the same name: auth_routes.ADMIN_DISPLAY_NAME).
  const adminName = "Ruta Admin";
  const initials = "RA";

  const cur = new URLSearchParams(location.search);
  const scoped = new URLSearchParams();
  for (const k of SCOPE_KEYS) if (cur.get(k)) scoped.set(k, cur.get(k));
  const qs = scoped.toString();

  const renderItems = (items, carryScope) =>
    items.map(({ to, label }) => (
      <NavLink
        key={to}
        to={carryScope && qs ? `${to}?${qs}` : to}
        className={({ isActive }) => `admin-nav-item${isActive ? " active" : ""}`}
        end={false}
      >
        {label}
      </NavLink>
    ));

  return (
    <div className="admin-page">
      <aside className="admin-sidebar">
        <div className="admin-logo">
          <h2>RutaSmart</h2>
          <span>Malanday–Recto route</span>
        </div>

        <div className="admin-user-info">
          <div className="admin-user-avatar">{initials}</div>
          <div>
            <div className="admin-user-name">{adminName}</div>
            <div className="admin-user-role">Administrator</div>
          </div>
        </div>

        <nav className="admin-nav" aria-label="Admin sections">
          <div className="admin-nav-section">Operations</div>
          {renderItems(NAV_OPERATIONS, true)}

          <div className="admin-nav-section" style={{ marginTop: 10 }}>Management</div>
          {renderItems(NAV_MANAGEMENT, false)}
        </nav>

        <button
          className="admin-signout"
          onClick={() => { authService.clearSession(); navigate("/login", { replace: true }); }}
        >
          Sign Out
        </button>
      </aside>

      <main className="admin-main">
        <Outlet />
      </main>
    </div>
  );
}
