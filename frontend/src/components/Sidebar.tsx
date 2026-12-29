import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { LogOut, ChevronLeft } from 'lucide-react';
import { Avatar } from './UserMenu';
import { HOME_ITEM, navItemsFor, isNavActive } from '../lib/navItems';

interface Props {
  collapsed: boolean;
  onToggle: () => void;
}

// Thanh bên trái — chỉ dùng trên máy tính (điện thoại dùng thanh tab dưới đáy: MobileNav)
export default function Sidebar({ collapsed, onToggle }: Props) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  // Mục đầu tiên của mọi vai trò: về trang chủ công khai của trung tâm
  const navItems = [HOME_ITEM, ...navItemsFor(user?.role)];

  const roleLabel = user?.role === 'admin' ? 'Quản trị viên' : user?.role === 'teacher' ? 'Giáo viên' : 'Học sinh';

  return (
    <>
      <aside
        className={`sidebar ${collapsed ? 'collapsed' : ''}`}
        style={{ zIndex: 100 }}
      >
        {/* Logo */}
        <div className="sidebar-logo">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <img src="/logo-sm.jpg" alt="Logo" style={{ height: 44, borderRadius: 8 }} />
              <div>
                <div style={{ color: 'white', fontWeight: 800, fontSize: '0.85rem', lineHeight: 1.2 }}>APLUS</div>
                <div style={{ color: 'rgba(255,255,255,0.6)', fontSize: '0.72rem' }}>HOÀNG MAI</div>
              </div>
            </div>
            <button
              type="button"
              aria-label="Thu gọn menu"
              title="Thu gọn menu"
              onClick={onToggle}
              style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.5)', cursor: 'pointer', padding: 4 }}
            >
              <ChevronLeft size={18} />
            </button>
          </div>
        </div>

        {/* User info */}
        <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Avatar name={user?.full_name} role={user?.role} size={36} />
            <div>
              <div style={{ color: 'white', fontWeight: 600, fontSize: '0.85rem', lineHeight: 1.2 }}>{user?.full_name}</div>
              <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.5)' }}>{roleLabel}</div>
            </div>
          </div>
        </div>

        {/* Nav */}
        <nav className="sidebar-nav">
          <div className="nav-section">Menu</div>
          {navItems.map((item) => {
            const { to, icon: Icon, label } = item;
            return (
            <NavLink
              key={to}
              to={to}
              end
              /* Dùng dạng hàm: NavLink KHÔNG tự gắn class "active" (nếu không, "/teacher" sẽ sáng ở mọi trang /teacher/...) */
              className={() => `nav-item ${isNavActive(item, pathname) ? 'active' : ''}`}
            >
              <Icon size={18} />
              <span>{label}</span>
            </NavLink>
            );
          })}
        </nav>

        {/* Bottom */}
        <div style={{ marginTop: 'auto', padding: '1rem', borderTop: '1px solid rgba(255,255,255,0.07)' }}>
          <button
            onClick={handleLogout}
            className="nav-item"
            style={{ width: '100%', background: 'none', border: 'none', cursor: 'pointer', color: 'rgba(255,100,100,0.8)', justifyContent: 'flex-start' }}
          >
            <LogOut size={18} />
            <span>Đăng xuất</span>
          </button>
        </div>
      </aside>
    </>
  );
}
