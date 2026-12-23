const { verifyActiveToken } = require('../services/security');

// API chỉ chấp nhận token ở header Authorization (KHÔNG nhận cookie phiên), nên cookie dùng cho
// /uploads không thể bị lợi dụng để gọi API thay người dùng từ trang web khác (CSRF).
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'Unauthorized' });
  req.user = verifyActiveToken(token);
  if (!req.user) return res.status(401).json({ message: 'Phiên đăng nhập đã hết hạn hoặc tài khoản đã bị khóa' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Không có quyền truy cập' });
    }
    next();
  };
}

module.exports = { authMiddleware, requireRole };
