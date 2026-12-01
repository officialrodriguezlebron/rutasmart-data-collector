import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { authService } from "./services/authService";
import ErrorBoundary  from "./components/ErrorBoundary";

import Login            from "./pages/Login";
import Signup           from "./pages/Signup";
import PassengerPage  from "./pages/PassengerPage";
import Dashboard        from "./pages/Dashboard";
import TripSetup        from "./pages/TripSetup";
import Recording        from "./pages/Recording";
import TripSummary      from "./pages/TripSummary";
import SavedTrips       from "./pages/SavedTrips";
import AdminShell       from "./pages/admin/AdminShell";
import AdminOverview    from "./pages/admin/AdminOverview";
import AdminDemandHotspots         from "./pages/admin/AdminDemandHotspots";
import AdminTrips       from "./pages/admin/AdminTrips";
import AdminStopZones   from "./pages/admin/AdminStopZones";
import AdminExport      from "./pages/admin/AdminExport";
import AdminConductors  from "./pages/admin/AdminConductors";
import { legacyRedirect } from "./utils/serviceScope";

// Conductor only
function RequireConductor({ children }) {
  if (!authService.isLoggedIn())  return <Navigate to="/login" replace />;
  if (!authService.isConductor()) return <Navigate to="/login" replace />;
  return children;
}

// Admin only
function RequireAdmin({ children }) {
  if (!authService.isLoggedIn()) return <Navigate to="/login" replace />;
  if (!authService.isAdmin())    return <Navigate to="/login" replace />;
  return children;
}

/**
 * Obsolete admin URLs (research pages consolidated into the four operations
 * pages). Redirects to the most relevant page, carrying date, direction and
 * trip filters; see utils/serviceScope.legacyRedirect for the mapping.
 */
function LegacyRedirect() {
  const { pathname, search } = useLocation();
  return <Navigate to={legacyRedirect(pathname, search)} replace />;
}

// Sends each role to their home screen
function RootRedirect() {
  if (!authService.isLoggedIn()) return <Navigate to="/login" replace />;
  return <Navigate to={authService.getHomeRoute()} replace />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <Router>
        <Routes>
        {/* Public — no login required */}
        <Route path="/route/:routeId" element={<PassengerPage />} />
        <Route path="/route"          element={<PassengerPage />} />
        <Route path="/login"          element={<Login />} />
        <Route path="/signup"         element={<Signup />} />
        <Route path="/"               element={<RootRedirect />} />

        {/* Conductor */}
        <Route path="/dashboard"   element={<RequireConductor><Dashboard /></RequireConductor>} />
        <Route path="/trip-setup"  element={<RequireConductor><TripSetup /></RequireConductor>} />
        <Route path="/record"      element={<RequireConductor><Recording /></RequireConductor>} />
        <Route path="/summary"     element={<RequireConductor><TripSummary /></RequireConductor>} />
        <Route path="/saved-trips" element={<RequireConductor><SavedTrips /></RequireConductor>} />

        {/* Admin area — ADMIN only (the backend scopes /admin/* and
            /analytics/* to ADMIN; the guard matches).

            Six destinations: Overview, Demand Hotspots, Trips, Stop Zones,
            Conductors, Export Data. The research pages were consolidated
            into these; their URLs stay valid as redirects (inside the guard,
            so an unauthenticated visitor still goes to /login first). */}
        <Route element={<RequireAdmin><AdminShell /></RequireAdmin>}>
          <Route path="/analytics" element={<LegacyRedirect />} />

          <Route path="/admin">
            <Route index element={<Navigate to="overview" replace />} />
            <Route path="overview"   element={<AdminOverview />} />
            <Route path="map"        element={<AdminDemandHotspots />} />
            <Route path="trips"      element={<AdminTrips />} />
            <Route path="stop-zones" element={<AdminStopZones />} />
            <Route path="conductors" element={<AdminConductors />} />
            <Route path="export"     element={<AdminExport />} />
            {["demand", "corridors", "zones", "research", "pipeline", "sensitivity", "evaluate", "overlap"]
              .map((p) => <Route key={p} path={p} element={<LegacyRedirect />} />)}
          </Route>
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Router>
    </ErrorBoundary>
  );
}
