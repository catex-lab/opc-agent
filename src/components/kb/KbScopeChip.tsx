import { useCallback } from 'react';
import { Tooltip } from 'tdesign-react';
import { Database } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  KB_SCOPE_STORAGE_PREFIX,
  readSavedKbScope,
} from './KnowledgeBasePanel';
import type { KbScope } from './types';
import { useTranslation, type MessageKey } from '../../i18n';

/** 范围词只在这里翻译；面板内部仍用 `KB_SCOPE_LABEL`，不在本轮范围内 */
const SCOPE_KEY: Record<KbScope, MessageKey> = {
  session: 'kb.scope.session',
  workspace: 'kb.scope.workspace',
  project: 'kb.scope.project',
  all: 'kb.scope.all',
};

interface KbScopeChipProps {
  sessionId: string;
}

/**
 * 会话头部入口：展示当前检索范围，点开进入 /knowledge 原生页面。
 *
 * 2026-12-21 页面化：以前这里内嵌一个 `KnowledgeBasePanel open={open}` 弹窗，
 * 于是同一个组件有两份实例、两套 scope state（会话头一份、导航条一份），
 * 页面化后统一走 /knowledge 路由 —— 两个入口落到同一个页面、同一份 scope。
 * 点击前把当前范围写回 localStorage，页面侧 openKnowledgeBase 会按锚点会话读取。
 */
export function KbScopeChip({ sessionId }: KbScopeChipProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const scope = readSavedKbScope(sessionId);
  const scopeLabel = t(SCOPE_KEY[scope]);

  const openKnowledge = useCallback(() => {
    try {
      localStorage.setItem(`${KB_SCOPE_STORAGE_PREFIX}${sessionId}`, scope);
    } catch {
      /* 存储不可用时仅影响下次进入的默认范围，不阻断导航 */
    }
    navigate('/knowledge');
  }, [navigate, scope, sessionId]);

  return (
    <Tooltip content={t('kb.chipTitle', { scope: scopeLabel })}>
      <button
        type="button"
        className="kb-chip tc-header-action"
        data-kb-chip
        aria-label={t('kb.chipAria', { scope: scopeLabel })}
        onClick={openKnowledge}
      >
        <Database size={14} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}
