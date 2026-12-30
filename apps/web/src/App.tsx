import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { Layout } from './components/Layout';
import { Spinner } from './components/ui';
import { useAuth } from './lib/auth';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import AcceptInvitePage from './pages/AcceptInvitePage';
import DashboardPage from './pages/DashboardPage';
import ProjectsPage from './pages/ProjectsPage';
import ProjectPage from './pages/ProjectPage';
import ProductsPage from './pages/ProductsPage';
import ProductDetailPage from './pages/ProductDetailPage';
import ValidationPage from './pages/ValidationPage';
import ClassificationPage from './pages/ClassificationPage';
import CategoriesPage from './pages/CategoriesPage';
import ExportsPage from './pages/ExportsPage';
import OnboardingPage from './pages/OnboardingPage';
import SettingsPage from './pages/SettingsPage';
import InternalPage from './pages/InternalPage';
import InternalCustomerPage from './pages/InternalCustomerPage';
import NotFoundPage from './pages/NotFoundPage';

function RequireAuth({ children }: { children: ReactNode }) {
  const { session, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center gap-3 text-sm text-muted">
        <Spinner /> Loading workspace…
      </div>
    );
  }
  if (!session) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <>{children}</>;
}

function RequireInternal({ children }: { children: ReactNode }) {
  const { isInternal } = useAuth();
  if (!isInternal) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { session, loading } = useAuth();
  if (loading) return null;
  if (session) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export default function App() {
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <PublicOnly>
            <LoginPage />
          </PublicOnly>
        }
      />
      <Route
        path="/register"
        element={
          <PublicOnly>
            <RegisterPage />
          </PublicOnly>
        }
      />
      {/* Public by design: both signed-in and signed-out users must reach invitation links. */}
      <Route path="/accept-invite" element={<AcceptInvitePage />} />
      <Route
        element={
          <RequireAuth>
            <Layout />
          </RequireAuth>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="projects/:projectId" element={<ProjectPage />} />
        <Route path="projects/:projectId/products" element={<ProductsPage />} />
        <Route path="projects/:projectId/products/:productId" element={<ProductDetailPage />} />
        <Route path="projects/:projectId/validation" element={<ValidationPage />} />
        <Route path="projects/:projectId/classification" element={<ClassificationPage />} />
        <Route path="projects/:projectId/exports" element={<ExportsPage />} />
        <Route path="categories" element={<CategoriesPage />} />
        <Route path="onboarding" element={<OnboardingPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route
          path="internal"
          element={
            <RequireInternal>
              <InternalPage />
            </RequireInternal>
          }
        />
        <Route
          path="internal/:organizationId"
          element={
            <RequireInternal>
              <InternalCustomerPage />
            </RequireInternal>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
