import React, { Suspense, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import ToastContainer from './components/Toast';
import Layout from './components/Layout';

import Login from './pages/Login';
import Home from './pages/Home';
import { lazyPage } from './lib/lazyPage';

const CourseDetail = lazyPage(() => import('./pages/public/CourseDetail'));
const MockExamTake = lazyPage(() => import('./pages/public/MockExam'));
const MockExamList = lazyPage(() => import('./pages/public/MockExam').then(m => ({ default: m.MockExamList })));
const StudentMockExams = lazyPage(() => import('./pages/public/MockExam').then(m => ({ default: m.StudentMockExams })));
const OutlineDetail = lazyPage(() => import('./pages/public/Outline'));
const OutlineList = lazyPage(() => import('./pages/public/Outline').then(m => ({ default: m.OutlineList })));
const StudentOutlines = lazyPage(() => import('./pages/public/Outline').then(m => ({ default: m.StudentOutlines })));
const StudentOutlineDetail = lazyPage(() => import('./pages/public/Outline').then(m => ({ default: m.StudentOutlineDetail })));

const AdminOverview = lazyPage(() => import('./pages/admin/AdminOverview'));
const UserManagement = lazyPage(() => import('./pages/admin/UserManagement'));
const CourseManagement = lazyPage(() => import('./pages/admin/CourseManagement'));
const AdminCourseDetail = lazyPage(() => import('./pages/admin/AdminCourseDetail'));
const ClassManagement = lazyPage(() => import('./pages/admin/ClassManagement'));
const SiteContent = lazyPage(() => import('./pages/admin/SiteContent'));
const AiKeys = lazyPage(() => import('./pages/admin/AiKeys'));
const MockExamManagement = lazyPage(() => import('./pages/admin/MockExamManagement'));

const TeacherDashboard = lazyPage(() => import('./pages/teacher/TeacherDashboard'));
const TeacherOverview = lazyPage(() => import('./pages/teacher/TeacherOverview'));
const TeacherCourseDetail = lazyPage(() => import('./pages/teacher/TeacherCourseDetail'));
const ClassDetail = lazyPage(() => import('./pages/teacher/ClassDetail'));
const HomeworkDetail = lazyPage(() => import('./pages/teacher/HomeworkDetail'));
const StudentManagement = lazyPage(() => import('./pages/teacher/StudentManagement'));
const AssistantManagement = lazyPage(() => import('./pages/teacher/AssistantManagement'));
const OutlineManagement = lazyPage(() => import('./pages/teacher/OutlineManagement'));

const StudentDashboard = lazyPage(() => import('./pages/student/StudentDashboard'));
const StudentOverview = lazyPage(() => import('./pages/student/StudentOverview'));
const StudentCourseDetail = lazyPage(() => import('./pages/student/StudentCourseDetail'));
const StudentClassDetail = lazyPage(() => import('./pages/student/StudentClassDetail'));

const ADMIN_PAGES = [
  AdminOverview, UserManagement, CourseManagement, AdminCourseDetail,
  ClassManagement, SiteContent, AiKeys, MockExamManagement,
];
const TEACHER_PAGES = [
  TeacherDashboard, TeacherOverview, TeacherCourseDetail, ClassDetail,
  HomeworkDetail, StudentManagement, AssistantManagement, OutlineManagement,
];
const STUDENT_PAGES = [
  StudentDashboard, StudentOverview, StudentCourseDetail, StudentClassDetail,
  StudentMockExams, StudentOutlines, StudentOutlineDetail,
];
const PAGES_BY_ROLE: Record<string, { preload: () => Promise<void> }[]> = {
  admin: [...ADMIN_PAGES, ...TEACHER_PAGES],
  teacher: TEACHER_PAGES,
  student: STUDENT_PAGES,
};

// Sau khi đăng nhập, lúc rảnh thì tải trước các trang của đúng vai trò để bấm menu không phải chờ
function usePreloadRolePages(role?: string) {
  useEffect(() => {
    if (!role) return;
    const pages = PAGES_BY_ROLE[role];
    if (!pages) return;
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (conn?.saveData) return;
    const run = () => { pages.forEach(p => { p.preload(); }); };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run);
      return () => window.cancelIdleCallback(id);
    }
    const t = window.setTimeout(run, 1500);
    return () => window.clearTimeout(t);
  }, [role]);
}

function PageLoading() {
  return (
    <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#888', flexDirection: 'column', gap: 12 }}>
      <div style={{ width: 36, height: 36, border: '3px solid #F0F0F0', borderTopColor: '#C62828', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
      Đang tải...
    </div>
  );
}

// Trang con trong Layout: Suspense riêng để thanh menu không biến mất khi đang tải trang
function inLayout(element: React.ReactElement) {
  return <Suspense fallback={null}>{element}</Suspense>;
}

function ProtectedRoute({ children, role }: { children: React.ReactElement; role?: string | string[] }) {
  const { user, loading } = useAuth();
  if (loading) return <PageLoading />;
  if (!user) return <Navigate to="/login" replace />;
  if (role) {
    const roles = Array.isArray(role) ? role : [role];
    if (!roles.includes(user.role)) return <Navigate to={`/${user.role}/overview`} replace />;
  }
  return children;
}

function AppRoutes() {
  const { user } = useAuth();
  usePreloadRolePages(user?.role);
  return (
    <Suspense fallback={<PageLoading />}>
    <Routes>
      <Route path="/" element={<Home />} />
      {/* Các mục giới thiệu nằm ngay trên trang chủ: giữ đường dẫn cũ, chuyển hướng về đúng mục */}
      <Route path="/hoc-sinh" element={<Navigate to="/#hoc-sinh" replace />} />
      <Route path="/giao-vien" element={<Navigate to="/#giao-vien" replace />} />
      <Route path="/khoa-hoc" element={<Navigate to="/#khoa-hoc" replace />} />
      <Route path="/kinh-nghiem" element={<Navigate to="/#kinh-nghiem" replace />} />
      <Route path="/courses/:id" element={<CourseDetail />} />
      {/* Thi thử cho khách vãng lai (không cần đăng nhập) */}
      <Route path="/thi-thu" element={<MockExamList />} />
      <Route path="/thi-thu/:id" element={<MockExamTake />} />
      {/* Đề cương ôn tập: khách vãng lai xem được (không cần đăng nhập) */}
      <Route path="/de-cuong" element={<OutlineList />} />
      <Route path="/de-cuong/:id" element={<OutlineDetail />} />
      <Route path="/login" element={user ? <Navigate to={`/${user.role}/overview`} replace /> : <Login />} />

      {/* Admin */}
      <Route path="/admin" element={<ProtectedRoute role="admin"><Layout /></ProtectedRoute>}>
        <Route index element={<Navigate to="/admin/overview" replace />} />
        <Route path="overview" element={inLayout(<AdminOverview />)} />
        <Route path="users" element={inLayout(<UserManagement />)} />
        <Route path="courses" element={inLayout(<CourseManagement />)} />
        <Route path="courses/:courseId" element={inLayout(<AdminCourseDetail />)} />
        <Route path="classes" element={inLayout(<ClassManagement />)} />
        <Route path="mock-exams" element={inLayout(<MockExamManagement />)} />
        <Route path="outlines" element={inLayout(<OutlineManagement />)} />
        <Route path="content" element={inLayout(<SiteContent />)} />
        <Route path="ai" element={inLayout(<AiKeys />)} />
        {/* Quảng cáo đã gộp vào Nội dung trang */}
        <Route path="ads" element={<Navigate to="/admin/content?tab=ads" replace />} />
      </Route>

      {/* Teacher (admin cũng vào được) */}
      <Route path="/teacher" element={<ProtectedRoute role={['teacher', 'admin']}><Layout /></ProtectedRoute>}>
        <Route index element={inLayout(<TeacherDashboard />)} />
        <Route path="overview" element={inLayout(<TeacherOverview />)} />
        <Route path="courses/:courseId" element={inLayout(<TeacherCourseDetail />)} />
        <Route path="classes/:id" element={inLayout(<ClassDetail />)} />
        <Route path="homework/:id" element={inLayout(<HomeworkDetail />)} />
        <Route path="students" element={inLayout(<StudentManagement />)} />
        <Route path="assistants" element={inLayout(<AssistantManagement />)} />
        <Route path="outlines" element={inLayout(<OutlineManagement />)} />
      </Route>

      {/* Student */}
      <Route path="/student" element={<ProtectedRoute role="student"><Layout /></ProtectedRoute>}>
        <Route index element={inLayout(<StudentDashboard />)} />
        <Route path="overview" element={inLayout(<StudentOverview />)} />
        <Route path="courses/:courseId" element={inLayout(<StudentCourseDetail />)} />
        {/* Trang "Lớp học của tôi" đã gộp vào "Khóa học của tôi" */}
        <Route path="classes" element={<Navigate to="/student" replace />} />
        <Route path="classes/:id" element={inLayout(<StudentClassDetail />)} />
        <Route path="mock-exams" element={inLayout(<StudentMockExams />)} />
        <Route path="outlines" element={inLayout(<StudentOutlines />)} />
        <Route path="outlines/:id" element={inLayout(<StudentOutlineDetail />)} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ToastContainer />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}
