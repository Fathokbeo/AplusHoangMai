import axios from 'axios';

const api = axios.create({ baseURL: '/api' });

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

api.interceptors.response.use(
  (r) => r,
  (err) => {
    const isLoginRequest = err.config?.url?.includes('/auth/login');
    if (err.response?.status === 401 && !isLoginRequest) {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      // /auth/session chạy ngầm ở mọi trang (kể cả trang công khai) → AuthContext tự xử lý, không chuyển trang
      if (!err.config?.url?.includes('/auth/session')) window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;
