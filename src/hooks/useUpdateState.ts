/**
 * 全局更新状态的唯一订阅点。
 *
 * `UpdateCard` 过去自己订阅一次 `window.opc.update`，现在弹窗与左下角图标
 * 也要读同一份状态。若三处各写一遍 `bridge()` 和 INITIAL，就会出现「图标说
 * 有更新、弹窗说还没有」这类只在真机上出现的分叉。
 *
 * ## 为什么要等桥
 *
 * 打包态 preload 在 React 挂载前就注入 `window.opc`，这里一次就能拿到。
 * 但浏览器验证脚本常在页面加载后才补桥（提前补会让应用走桌面分支，
 * `/settings` 反而渲染不出来）。所以桥缺席时做一个短轮询，拿到后立刻订阅
 * 并取一次当前状态；拿到之前界面保持 INITIAL，不渲染任何假更新。
 */
import { useEffect, useState } from 'react';
import type { UpdateState } from '../../shared/update';

export interface UpdateBridge {
  update?: {
    getState: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    download: () => Promise<UpdateState>;
    quitAndInstall: () => Promise<{ ok: boolean; error?: string }>;
    dismiss: () => Promise<UpdateState>;
    onStateChange: (cb: (state: UpdateState) => void) => () => void;
  };
}

export type UpdateApi = NonNullable<UpdateBridge['update']>;

const INITIAL: UpdateState = {
  phase: 'idle',
  currentVersion: '—',
  supported: false,
};

/** 验证脚本补桥的等待上限由调用方组件生命周期决定；500ms 对真机无感 */
const BRIDGE_POLL_MS = 500;

function readBridge(): UpdateApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { opc?: UpdateBridge }).opc?.update;
}

export function useUpdateState(): { api?: UpdateApi; state: UpdateState } {
  const [api, setApi] = useState<UpdateApi | undefined>(() => readBridge());
  const [state, setState] = useState<UpdateState>(INITIAL);

  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const attach = (bridge: UpdateApi) => {
      if (!alive || off) return;
      off = bridge.onStateChange?.(next => {
        if (alive && next) setState(next);
      });
      void bridge.getState?.().then(next => {
        if (alive && next) setState(next);
      }).catch(() => undefined);
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      setApi(bridge);
    };

    const first = readBridge();
    if (first) {
      attach(first);
    } else {
      timer = setInterval(() => {
        const candidate = readBridge();
        if (candidate) attach(candidate);
      }, BRIDGE_POLL_MS);
    }

    return () => {
      alive = false;
      off?.();
      if (timer) clearInterval(timer);
    };
  }, []);

  return { api, state };
}
