import {
  LayoutDashboard, Users, BookOpen, GraduationCap, School, LayoutTemplate, UserCog, Sparkles, Home, ClipboardCheck, Bot, BookMarked,
  type LucideIcon,
} from 'lucide-react';

// Danh sách mục menu theo vai trò — dùng chung cho thanh bên (máy tính) và thanh tab dưới đáy (điện thoại).
//   label: tên đầy đủ (thanh bên, bảng "Thêm"); short: tên ngắn dưới biểu tượng trên thanh tab
//   also: các đường dẫn con cũng tính là đang ở mục này (vd: đang xem 1 lớp → mục "Khóa học" sáng)
export type NavItem = { to: string; icon: LucideIcon; label: string; short: string; also?: string[] };

export const HOME_ITEM: NavItem = { to: '/', icon: Home, label: 'Trang chủ', short: 'Trang chủ' };

const ADMIN: NavItem[] = [
  { to: '/admin/overview', icon: LayoutDashboard, label: 'Tổng quan', short: 'Tổng quan' },
  { to: '/admin/users', icon: Users, label: 'Quản lý tài khoản', short: 'Tài khoản' },
  { to: '/admin/courses', icon: BookOpen, label: 'Khóa học', short: 'Khóa học' },
  { to: '/admin/classes', icon: School, label: 'Lớp học', short: 'Lớp học' },
  { to: '/admin/mock-exams', icon: ClipboardCheck, label: 'Thi thử', short: 'Thi thử' },
  { to: '/admin/outlines', icon: BookMarked, label: 'Đề cương', short: 'Đề cương' },
  { to: '/admin/content', icon: LayoutTemplate, label: 'Nội dung trang', short: 'Nội dung' }, // gồm cả Quảng cáo + Trợ giảng
  { to: '/admin/ai', icon: Bot, label: 'AI chấm bài', short: 'AI chấm' },
];

const TEACHER: NavItem[] = [
  { to: '/teacher/overview', icon: Sparkles, label: 'Tổng quát', short: 'Tổng quát' },
  { to: '/teacher', icon: LayoutDashboard, label: 'Khóa học của tôi', short: 'Khóa học', also: ['/teacher/courses', '/teacher/classes', '/teacher/homework'] },
  { to: '/teacher/students', icon: GraduationCap, label: 'Học sinh', short: 'Học sinh' },
  { to: '/teacher/assistants', icon: UserCog, label: 'Trợ giảng', short: 'Trợ giảng' },
  // Sau "Trợ giảng": thanh tab điện thoại (4 mục đầu) giữ nguyên như cũ, Đề cương nằm trong "Thêm"
  { to: '/teacher/outlines', icon: BookMarked, label: 'Đề cương', short: 'Đề cương' },
];

const STUDENT: NavItem[] = [
  { to: '/student/overview', icon: Sparkles, label: 'Tổng quát', short: 'Tổng quát' },
  { to: '/student', icon: BookOpen, label: 'Khóa học của tôi', short: 'Khóa học', also: ['/student/courses', '/student/classes'] },
  { to: '/student/mock-exams', icon: ClipboardCheck, label: 'Thi thử', short: 'Thi thử' },
  { to: '/student/outlines', icon: BookMarked, label: 'Đề cương', short: 'Đề cương' },
];

export function navItemsFor(role?: string): NavItem[] {
  return role === 'admin' ? ADMIN : role === 'teacher' ? TEACHER : STUDENT;
}

// Mục có đang được chọn không: trùng đường dẫn (mục gốc như "/teacher" phải trùng khít), hoặc nằm trong `also`
export function isNavActive(item: NavItem, pathname: string) {
  const exact = item.to.split('/').length <= 2;
  if (exact ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`)) return true;
  return (item.also || []).some((p) => pathname === p || pathname.startsWith(`${p}/`));
}
