import { useState, useEffect } from 'react';
import api from '../../lib/api';
import Modal from '../../components/Modal';
import { toast } from '../../components/Toast';
import { Plus, Edit, Trash2, Search, UserCheck, UserX, Eye, EyeOff } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';

interface ClassRef { id: number; title: string; course_title: string | null; }
interface User {
  id: number;
  username: string;
  full_name: string;
  parent_phone: string;
  role: string;
  active: number;
  created_at: string;
  plain_password: string | null;
  classes?: ClassRef[];
}

export default function UserManagement() {
  const { user: me } = useAuth(); // không cho tự khóa / tự xóa tài khoản đang dùng
  const [users, setUsers] = useState<User[]>([]);
  const [filtered, setFiltered] = useState<User[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState({ username: '', password: '', full_name: '', parent_phone: '', role: 'student' });
  const [searchParams] = useSearchParams();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [showPw, setShowPw] = useState(false);
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [expandedClasses, setExpandedClasses] = useState<Set<number>>(new Set());

  const toggleClasses = (id: number) => {
    setExpandedClasses((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    const r = searchParams.get('role');
    if (r) setRoleFilter(r);
    fetchUsers();
    api.get('/admin/classes').then((r) => setClasses(r.data)).catch(() => {});
  }, []);

  useEffect(() => {
    let f = users;
    if (roleFilter !== 'all') f = f.filter((u) => u.role === roleFilter);
    // Chia học sinh theo lớp: chọn 1 lớp → chỉ hiện học sinh của lớp đó (thuận tiện xóa/thao tác hàng loạt)
    if (classFilter !== 'all') f = f.filter((u) => u.classes?.some((c) => String(c.id) === classFilter));
    if (search) f = f.filter((u) => u.full_name.toLowerCase().includes(search.toLowerCase()) || u.username.toLowerCase().includes(search.toLowerCase()));
    setFiltered(f);
    setSelected(new Set()); // reset selection khi đổi filter
  }, [users, search, roleFilter, classFilter]);

  // Lọc theo lớp chỉ áp dụng cho học sinh → khi chọn lớp, tự bỏ lọc vai trò khác học sinh
  useEffect(() => {
    if (classFilter !== 'all' && roleFilter === 'teacher') setRoleFilter('all');
  }, [classFilter]);

  const fetchUsers = async () => {
    try {
      const { data } = await api.get('/admin/users');
      setUsers(data);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không tải được danh sách tài khoản');
    }
  };

  const openCreate = () => {
    setEditing(null);
    setForm({ username: '', password: '', full_name: '', parent_phone: '', role: 'student' });
    setModal(true);
  };

  const openEdit = (u: User) => {
    setEditing(u);
    setForm({ username: u.username, password: '', full_name: u.full_name, parent_phone: u.parent_phone || '', role: u.role });
    setModal(true);
  };

  const handleSave = async () => {
    if (!form.full_name || (!editing && (!form.username || !form.password))) {
      toast.error('Vui lòng điền đầy đủ thông tin');
      return;
    }
    setLoading(true);
    try {
      if (editing) {
        const payload: any = { full_name: form.full_name, parent_phone: form.parent_phone };
        if (form.password) payload.password = form.password;
        await api.put(`/admin/users/${editing.id}`, payload);
        toast.success('Đã cập nhật tài khoản');
      } else {
        await api.post('/admin/users', form);
        toast.success('Đã tạo tài khoản');
      }
      setModal(false);
      fetchUsers();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Có lỗi xảy ra');
    } finally {
      setLoading(false);
    }
  };

  const toggleActive = async (u: User) => {
    try {
      await api.put(`/admin/users/${u.id}`, { active: !u.active });
      toast.success(u.active ? 'Đã vô hiệu hóa' : 'Đã kích hoạt');
      fetchUsers();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không cập nhật được tài khoản');
    }
  };

  const deleteUser = async (u: User) => {
    if (!confirm(`Xóa VĨNH VIỄN tài khoản "${u.full_name}"?\nToàn bộ dữ liệu liên quan sẽ bị xóa và không thể khôi phục.`)) return;
    try {
      await api.delete(`/admin/users/${u.id}`);
      toast.success('Đã xóa vĩnh viễn');
      fetchUsers();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Lỗi');
    }
  };

  const bulkDelete = async () => {
    const ids = [...selected];
    if (ids.length === 0 || loading) return;
    if (!confirm(`Xóa VĨNH VIỄN ${ids.length} tài khoản đã chọn?\nToàn bộ dữ liệu liên quan sẽ bị xóa và không thể khôi phục.`)) return;
    setLoading(true);
    try {
      const { data } = await api.post('/admin/users/bulk-delete', { ids });
      toast.success(data.message || `Đã xóa ${ids.length} tài khoản`);
      setSelected(new Set());
      fetchUsers();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Lỗi');
    } finally {
      setLoading(false);
    }
  };

  const toggleSelect = (id: number) => {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  };

  const toggleSelectAll = () => {
    if (allChecked) setSelected(new Set());
    else setSelected(new Set(selectable.map((u) => u.id)));
  };

  const toggleReveal = (id: number) => {
    const next = new Set(revealed);
    next.has(id) ? next.delete(id) : next.add(id);
    setRevealed(next);
  };

  const roleLabels: any = { admin: 'Admin', teacher: 'Giáo viên', student: 'Học sinh' };
  const roleBadge: any = { admin: 'badge-red', teacher: 'badge-blue', student: 'badge-green' };

  const selectable = filtered.filter((u) => u.id !== me?.id);
  const allChecked = selectable.length > 0 && selected.size === selectable.length;

  return (
    <div className="fade-in">
      <div className="page-head">
        <h1 className="page-title" style={{ margin: 0 }}>Quản lý tài khoản</h1>
        <button className="btn btn-primary" onClick={openCreate}>
          <Plus size={16} /> Tạo tài khoản
        </button>
      </div>

      {/* Filters */}
      <div className="filter-bar" style={{ marginBottom: '1rem' }}>
        <div className="filter-search" style={{ position: 'relative' }}>
          <Search size={15} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#999' }} />
          <input className="input" style={{ paddingLeft: 32 }} placeholder="Tìm kiếm..." value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select className="input" aria-label="Lọc theo vai trò" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)}>
          <option value="all">Tất cả vai trò</option>
          <option value="teacher">Giáo viên</option>
          <option value="student">Học sinh</option>
          <option value="admin">Admin</option>
        </select>
        <select className="input" aria-label="Lọc học sinh theo lớp" value={classFilter} onChange={(e) => setClassFilter(e.target.value)} title="Lọc học sinh theo lớp">
          <option value="all">Tất cả lớp</option>
          {classes.map((c) => (
            <option key={c.id} value={c.id}>{c.course_title ? `${c.course_title} · ` : ''}{c.title}</option>
          ))}
        </select>
        <button className="btn btn-outline btn-sm" onClick={() => setShowPw(!showPw)} title={showPw ? 'Ẩn tất cả mật khẩu' : 'Hiện tất cả mật khẩu'}>
          {showPw ? <EyeOff size={15} /> : <Eye size={15} />} {showPw ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
        </button>
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, background: '#FFEBEE', border: '1px solid #FFCDD2', borderRadius: 10, padding: '0.6rem 1rem', marginBottom: '1rem' }}>
          <span style={{ fontSize: '0.88rem', color: '#C62828', fontWeight: 600 }}>Đã chọn {selected.size} tài khoản</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set())}>Bỏ chọn</button>
            <button className="btn btn-primary btn-sm" onClick={bulkDelete} disabled={loading}>
              <Trash2 size={14} /> {loading ? 'Đang xóa…' : `Xóa ${selected.size} tài khoản`}
            </button>
          </div>
        </div>
      )}

      {/* Điện thoại: bảng thành thẻ nên không còn ô "chọn tất cả" ở đầu bảng → đặt riêng ở đây */}
      {selectable.length > 0 && (
        <label className="mobile-select-all">
          <input type="checkbox" checked={allChecked} onChange={toggleSelectAll} style={{ width: 18, height: 18 }} /> Chọn tất cả ({selectable.length})
        </label>
      )}

      <div className="table-wrap">
        <table className="table-cards">
          <thead>
            <tr>
              <th style={{ width: 40 }}>
                <input type="checkbox" aria-label="Chọn tất cả" checked={allChecked} onChange={toggleSelectAll} style={{ cursor: 'pointer', width: 16, height: 16 }} />
              </th>
              <th>Họ tên</th>
              <th>Tên đăng nhập</th>
              <th>Mật khẩu</th>
              <th>Số điện thoại</th>
              <th>Vai trò</th>
              <th>Trạng thái</th>
              <th>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((u) => {
              const isRevealed = showPw || revealed.has(u.id);
              return (
              <tr key={u.id} style={selected.has(u.id) ? { background: '#FFF8F8' } : undefined}>
                <td className="tc-check">
                  {u.id !== me?.id && <input type="checkbox" aria-label={`Chọn ${u.full_name}`} checked={selected.has(u.id)} onChange={() => toggleSelect(u.id)} style={{ cursor: 'pointer', width: 18, height: 18 }} />}
                </td>
                <td className="tc-main">
                  {u.role === 'student' ? (
                    <>
                      <strong
                        style={{ cursor: 'pointer' }}
                        title={expandedClasses.has(u.id) ? 'Ẩn danh sách lớp' : 'Xem danh sách lớp'}
                        onClick={() => toggleClasses(u.id)}
                      >
                        {u.full_name}
                      </strong>
                      {expandedClasses.has(u.id) && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                          {u.classes && u.classes.length > 0 ? u.classes.map((c) => (
                            <span key={c.id} className="badge badge-blue" style={{ fontSize: '0.68rem' }}>
                              {c.course_title ? `${c.course_title} · ` : ''}{c.title}
                            </span>
                          )) : <span className="badge badge-gray" style={{ fontSize: '0.68rem' }}>Chưa có lớp</span>}
                        </div>
                      )}
                    </>
                  ) : <strong>{u.full_name}</strong>}
                </td>
                <td data-label="Tên đăng nhập" style={{ color: '#888', fontFamily: 'monospace' }}>{u.username}</td>
                <td data-label="Mật khẩu" style={{ fontFamily: 'monospace', color: '#555' }}>
                  {u.plain_password ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>{isRevealed ? u.plain_password : '••••••'}</span>
                      {!showPw && (
                        <button className="btn btn-ghost btn-sm btn-icon" style={{ padding: 2 }} onClick={() => toggleReveal(u.id)} title={isRevealed ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'} aria-label={isRevealed ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}>
                          {isRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      )}
                    </span>
                  ) : <span style={{ color: '#bbb' }}>—</span>}
                </td>
                <td data-label="Số điện thoại" style={{ color: '#888' }}>{u.parent_phone || '—'}</td>
                <td data-label="Vai trò"><span className={`badge ${roleBadge[u.role]}`}>{roleLabels[u.role]}</span></td>
                <td data-label="Trạng thái">
                  <span className={`badge ${u.active ? 'badge-green' : 'badge-gray'}`}>
                    {u.active ? 'Hoạt động' : 'Vô hiệu'}
                  </span>
                </td>
                <td className="tc-actions">
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-ghost btn-sm btn-icon" title="Sửa" aria-label={`Sửa ${u.full_name}`} onClick={() => openEdit(u)}><Edit size={14} /></button>
                    {u.id !== me?.id && <>
                    <button className="btn btn-ghost btn-sm btn-icon" aria-label={`${u.active ? 'Vô hiệu hóa' : 'Kích hoạt'} ${u.full_name}`} title={u.active ? 'Vô hiệu hóa' : 'Kích hoạt'} onClick={() => toggleActive(u)}>
                      {u.active ? <UserX size={14} /> : <UserCheck size={14} />}
                    </button>
                    <button className="btn btn-ghost btn-sm btn-icon" title="Xóa vĩnh viễn" aria-label={`Xóa ${u.full_name}`} style={{ color: '#C62828' }} onClick={() => deleteUser(u)}><Trash2 size={14} /></button>
                    </>}
                  </div>
                </td>
              </tr>
            )})}
            {filtered.length === 0 && (
              <tr><td colSpan={8} style={{ textAlign: 'center', color: '#999', padding: '2rem' }}>Không có tài khoản nào</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={modal}
        onClose={() => setModal(false)}
        title={editing ? 'Chỉnh sửa tài khoản' : 'Tạo tài khoản mới'}
        footer={
          <>
            <button className="btn btn-ghost" onClick={() => setModal(false)}>Hủy</button>
            <button className="btn btn-primary" onClick={handleSave} disabled={loading}>
              {loading ? 'Đang lưu...' : editing ? 'Cập nhật' : 'Tạo tài khoản'}
            </button>
          </>
        }
      >
        <div className="form-group">
          <label className="label">Họ và tên *</label>
          <input className="input" placeholder="Nguyễn Văn A" value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} />
        </div>
        {!editing && (
          <div className="form-group">
            <label className="label">Tên đăng nhập *</label>
            <input className="input" placeholder="vd: nguyenvana" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
          </div>
        )}
        <div className="form-group">
          <label className="label">{editing ? 'Mật khẩu mới (để trống nếu không đổi)' : 'Mật khẩu *'}</label>
          <input className="input" type="text" placeholder="Mật khẩu" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </div>
        <div className="form-group">
          <label className="label">Số điện thoại</label>
          <input className="input" type="tel" placeholder="vd: 0912 345 678" value={form.parent_phone} onChange={(e) => setForm({ ...form, parent_phone: e.target.value })} />
        </div>
        {!editing && (
          <div className="form-group">
            <label className="label">Vai trò *</label>
            <select className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="student">Học sinh</option>
              <option value="teacher">Giáo viên</option>
            </select>
          </div>
        )}
      </Modal>
    </div>
  );
}
