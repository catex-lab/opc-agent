import { useState, useEffect, useCallback, useRef } from 'react';
import { Model } from '../types';
import { asProvenance, type Provenance } from '../../shared/provenance';
import { bootPref } from '../prefs';
import { subscribeCredentialChanges } from '../lib/credentialEvents';
import { api } from '../api';

const STORAGE_KEY = 'defaultModel';

export function useModels() {
  const [models, setModels] = useState<Model[]>([]);
  /** P0：这份平台清单的来源 / 取数时刻 / 是否校验过（老服务端为 null） */
  const [modelProvenance, setModelProvenance] = useState<Provenance | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    // A135：服务端注入的默认模型优先，localStorage 只是兜底（打包态每次换源）
    return bootPref('defaultModel') || localStorage.getItem(STORAGE_KEY) || '';
  });

  /** 上一份清单里的模型名。用来分辨「从清单里选的」和「用户手填的」——
   *  后者不在旧清单里，刷新时绝不能被回落抹掉（A151 的教训：清单为空 ≠ 没有）。 */
  const catalogIdsRef = useRef<Set<string>>(new Set());

  /* #16 / P0-2：selectedModel 有四个写入口（本 hook 的 fetch、App 的会话恢复、
     Agent 清单同步、模型解析回显），其中只有这里写 localStorage。旧写法把写入
     埋在 fetchModels 的 if 分支里，而 fetchModels 的闭包捕获的是**首次渲染**的
     selectedModel（初始 effect 只装一次），App 那几处改写又都不写镜像 ——
     于是界面已经是 fx-v2、localStorage 还停在 fx-v1，且高并发下会话恢复能把
     选中值反复拉回一个清单里根本不存在的名字（触发器显示「选择模型」）。

     改成单一出口：任何一处改了 selectedModel，镜像都跟着走；fetch 用 ref 读
     最新值，不再拿陈旧闭包做判断。localStorage 仍是镜像（7 条闸门断言），不删。 */
  const selectedRef = useRef(selectedModel);
  useEffect(() => {
    selectedRef.current = selectedModel;
  }, [selectedModel]);
  useEffect(() => {
    if (selectedModel) localStorage.setItem(STORAGE_KEY, selectedModel);
  }, [selectedModel]);

  const fetchModels = useCallback(async () => {
    try {
      const res = await api.get('/api/models');
      const data = await res.json();
      const list: Model[] = Array.isArray(data.models) ? data.models : [];
      setModels(list);
      // 腐败结构不许升格成「已校验」：asProvenance 只认真布尔 true
      setModelProvenance(asProvenance(data.provenance));

      const prevIds = catalogIdsRef.current;
      const nextIds = new Set(list.map(m => m.modelId));
      catalogIdsRef.current = nextIds;

      // 用 ref 读当前值，而不是闭包里那次渲染的快照。
      const current = selectedRef.current;
      if (!current) {
        // 初始 / 被清空后的补默认：沿用旧行为
        const savedDefault = bootPref('defaultModel') || localStorage.getItem(STORAGE_KEY);
        const modelToUse = savedDefault && nextIds.has(savedDefault)
          ? savedDefault
          : (data.defaultModel || list[0]?.modelId);
        if (modelToUse) setSelectedModel(modelToUse);
      } else if (
        nextIds.size > 0 &&
        !nextIds.has(current) &&
        prevIds.size > 0 &&
        prevIds.has(current)
      ) {
        // 旧清单里的选中项在新清单里消失了（换账号后 provider 模型全变）。
        // 只在「它确实来自上一份清单」时回落，手填的名字一概不动。
        const fallback = data.defaultModel || list[0].modelId;
        if (fallback) setSelectedModel(fallback);
      }
      // localStorage 的写入统一交给上面的 effect，不再散落在这里。
    } catch (error) {
      console.error('Failed to fetch models:', error);
    }
    // 依赖必须为空：fetchModels 由订阅的 fetchRef 持有，一旦跟着 selectedModel
    // 变化，订阅虽不重挂，但任何一次选中都会换掉函数引用，反而制造时序抖动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 初始加载
  useEffect(() => {
    void fetchModels();
    // 只跑一次：后续刷新由下面的订阅与 App 的 modelsEpoch 负责
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * #16：服务端清了模型缓存，前端这份清单也必须跟着重拉。
   *
   * 用 ref 拿最新的 fetchModels，订阅本身只装一次 —— 否则 `selectedModel`
   * 一变就重挂订阅，中途那几毫秒的事件会丢。
   */
  const fetchRef = useRef(fetchModels);
  useEffect(() => {
    fetchRef.current = fetchModels;
  }, [fetchModels]);

  useEffect(() => subscribeCredentialChanges(() => {
    void fetchRef.current();
  }), []);

  return {
    models,
    modelProvenance,
    selectedModel,
    setSelectedModel,
    fetchModels,
  };
}
