import { useEffect, useRef } from 'react';

// Hàng tab cuộn ngang trên điện thoại (.tab-strip): đưa tab đang chọn vào tầm nhìn khi mở trang / đổi tab.
// Tab đang chọn đánh dấu bằng aria-current. Chỉ cuộn ngang trong hàng tab, không làm trang nhảy.
export default function useActiveTabInView<T extends HTMLElement = HTMLDivElement>(active: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const box = ref.current;
    const tab = box?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!box || !tab || box.scrollWidth <= box.clientWidth) return;
    const b = box.getBoundingClientRect();
    const t = tab.getBoundingClientRect();
    box.scrollLeft += t.left - b.left - (b.width - t.width) / 2;
  }, [active]);
  return ref;
}
