import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

// Khi web vừa cập nhật, file chunk cũ có thể đã bị xoá → import lỗi.
// Tải lại trang ĐÚNG MỘT LẦN (trong 60 giây) để lấy bản mới.
const RELOAD_KEY = 'aplus-chunk-reload';
const RELOAD_WINDOW_MS = 60_000;

function reloadOnce(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY));
    if (last && Date.now() - last < RELOAD_WINDOW_MS) return false;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PreloadableComponent<T extends ComponentType<any>> = LazyExoticComponent<T> & {
  preload: () => Promise<void>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyPage<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): PreloadableComponent<T> {
  const Component = lazy(() =>
    load().catch((err: unknown) => {
      // Đang tải lại: trả promise không bao giờ xong để không nháy lỗi
      if (reloadOnce()) return new Promise<never>(() => {});
      throw err;
    }),
  ) as PreloadableComponent<T>;
  // preload lỗi thì im lặng, không bao giờ tải lại trang
  Component.preload = () => load().then(() => undefined, () => undefined);
  return Component;
}
