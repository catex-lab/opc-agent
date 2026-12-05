import { useCallback, useState } from 'react';
import { Tooltip } from 'tdesign-react';
import { Database } from 'lucide-react';
import { KnowledgeBasePanel, readSavedKbScope } from './KnowledgeBasePanel';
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
  sessionTitle?: string;
}

/** 会话头部入口：展示当前检索范围，点开是完整的知识库面板。 */
export function KbScopeChip({ sessionId, sessionTitle }: KbScopeChipProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<KbScope>(() => readSavedKbScope(sessionId));
  const scopeLabel = t(SCOPE_KEY[scope]);

  const handleScopeChange = useCallback((next: KbScope) => {
    setScope(next);
  }, []);

  return (
    <>
      <Tooltip content={t('kb.chipTitle', { scope: scopeLabel })}>
        <button
          type="button"
          className="kb-chip tc-header-action"
          data-kb-chip
          aria-haspopup="dialog"
          aria-expanded={open}
          // 阶段 4 起恒为纯图标：名称与当前范围由 Tooltip 承担，
          // aria-label 保留给读屏；不再随行宽换形态。
          aria-label={t('kb.chipAria', { scope: scopeLabel })}
          onClick={() => setOpen(true)}
        >
          <Database size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </Tooltip>
      <KnowledgeBasePanel
        open={open}
        sessionId={sessionId}
        sessionTitle={sessionTitle}
        scope={scope}
        onScopeChange={handleScopeChange}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
