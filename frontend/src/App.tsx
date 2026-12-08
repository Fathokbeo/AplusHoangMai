import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import ToastContainer from './components/Toast';
import Layout from './components/Layout';

import Login from './pages/Login';
import Home from './pages/Home';
import CourseDetail from './pages/public/CourseDetail';
import MockExamTake, { MockExamList, StudentMockExams } from './pages/public/MockExam';
import OutlineDetail, { OutlineList, StudentOutlines, StudentOutlineDetail } from './pages/public/Outline';

import AdminOverview from './pages/admin/AdminOverview';
import UserManagement from './pages/admin/UserManagement';
import CourseManagement from './pages/admin/CourseManagement';
import AdminCourseDetail from './pages/admin/AdminCourseDetail';
import ClassManagement from './pages/admin/ClassManagement';
import SiteContent from './pages/admin/SiteContent';
import AiKeys from './pages/admin/AiKeys';
import MockExamManagement from './pages/admin/MockExamManagement';

import TeacherDashboard from './pages/teacher/TeacherDashboard';
import TeacherOverview from './pages/teacher/TeacherOverview';
import TeacherCourseDetail from './pages/teacher/TeacherCourseDetail';
import ClassDetail from './pages/teacher/ClassDetail';
import HomeworkDetail from './pages/teacher/HomeworkDetail';
import StudentManagement from './pages/teacher/StudentManagement';
import AssistantManagement from './pages/teacher/AssistantManagement';
import OutlineManagement from './pages/teacher/OutlineManagement';

import StudentDashboard from './pages/student/StudentDashboard';
import StudentOverview from './pages/student/StudentOverview';
import StudentCourseDetail from './pages/student/StudentCourseDetail';
import StudentClassDetail from './pages/student/StudentClassDetail';

function ProtectedRoute({ children, role }: { children: React.ReactElement; role?: string | string[] }) {
  const { user, loading } = useAuth();
  if (loading) return (
    <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#888', flexDirection: 'column', gap: 12 }}>
      <div style={{ width: 36, height: 36, border: '3px solid #F0F0F0', borderTopColor: '#C62828', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }} />
      Đang tải...
    </div>
  );
  if (!user) return <Navigate to="/login" replace />;
  if (role) {
    const roles = Array.isArray(role) ? role : [role];
    if (!roles.includes(user.role)) return <Navigate to={`/${user.role}/overview`} replace />;
  }
  return children;
}

function AppRoutes() {
  const { user } = useAuth();
  return (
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
        <Route path="overview" element={<AdminOverview />} />
        <Route path="users" element={<UserManagement />} />
        <Route path="courses" element={<CourseManagement />} />
        <Route path="courses/:courseId" element={<AdminCourseDetail />} />
        <Route path="classes" element={<ClassManagement />} />
        <Route path="mock-exams" element={<MockExamManagement />} />
        <Route path="outlines" element={<OutlineManagement />} />
        <Route path="content" element={<SiteContent />} />
        <Route path="ai" element={<AiKeys />} />
        {/* Quảng cáo đã gộp vào Nội dung trang */}
        <Route path="ads" element={<Navigate to="/admin/content?tab=ads" replace />} />
      </Route>

      {/* Teacher (admin cũng vào được) */}
      <Route path="/teacher" element={<ProtectedRoute role={['teacher', 'admin']}><Layout /></ProtectedRoute>}>
        <Route index element={<TeacherDashboard />} />
        <Route path="overview" element={<TeacherOverview />} />
        <Route path="courses/:courseId" element={<TeacherCourseDetail />} />
        <Route path="classes/:id" element={<ClassDetail />} />
        <Route path="homework/:id" element={<HomeworkDetail />} />
        <Route path="students" element={<StudentManagement />} />
        <Route path="assistants" element={<AssistantManagement />} />
        <Route path="outlines" element={<OutlineManagement />} />
      </Route>

      {/* Student */}
      <Route path="/student" element={<ProtectedRoute role="student"><Layout /></ProtectedRoute>}>
        <Route index element={<StudentDashboard />} />
        <Route path="overview" element={<StudentOverview />} />
        <Route path="courses/:courseId" element={<StudentCourseDetail />} />
        {/* Trang "Lớp học của tôi" đã gộp vào "Khóa học của tôi" */}
        <Route path="classes" element={<Navigate to="/student" replace />} />
        <Route path="classes/:id" element={<StudentClassDetail />} />
        <Route path="mock-exams" element={<StudentMockExams />} />
        <Route path="outlines" element={<StudentOutlines />} />
        <Route path="outlines/:id" element={<StudentOutlineDetail />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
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
