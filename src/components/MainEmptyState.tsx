import { MessagesSquare, Search } from 'lucide-react';
import { EmptyState } from './EmptyState';
import { TcButton } from './TcButton';
import type { NavKey } from './NavRail';

/** 未选中会话时的空态 */
export function MainEmptyState({
  onGoContacts,
  nav,
  contactsNoMatch,
  onClearContactsSearch,
  onStartChat,
}: {
  onGoContacts: () => void;
  nav: NavKey;
  /** E-2：通讯录搜索无结果 —— 右侧要换成「没有匹配的 Agent」空态，
      不再说与事实矛盾的「从左侧选一个 Agent 开始对话」。 */
  contactsNoMatch?: boolean;
  onClearContactsSearch?: () => void;
  /** S3-1：「发起会话」主按钮（开始与第一个就绪 Agent 的会话） */
  onStartChat?: () => void;
}) {
  if (nav === 'contacts') {
    if (contactsNoMatch) {
      return (
        <div className="flex min-w-0 flex-1 items-center justify-center">
          <EmptyState
            icon={Search}
            title="没有匹配的 Agent"
            description="试试换个关键词，或清除搜索查看全部"
            action="清除搜索"
            onAction={onClearContactsSearch}
          />
        </div>
      );
    }
    return (
      <div className="flex min-w-0 flex-1 items-center justify-center">
        {/* S3-1 / 共性 3：右侧空白改用统一空态组件（图标 + 标题 + 一行说明 +
            「发起会话」主按钮），与项目 / 扩展 / 搜索无结果同一结构。 */}
        <EmptyState
          icon={MessagesSquare}
          title="从左侧选一个 Agent 开始对话"
          description="也可以点右上角 + 发起群聊，把几个 Agent 拉到一起干活"
          action={onStartChat ? '发起会话' : undefined}
          onAction={onStartChat}
        />
      </div>
    );
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 text-center sm:px-8">
      {/* A37：需求「右侧区域仅保留标题和打开通讯录组件」。
          去掉的是一整块 56px 的图标 + 一段三行的解释文字：
          那段话在通讯录页也会出现（那边讲的是同一件事），
          两处都说等于都没说清；而这块区域本来就只是「空」，不需要装饰。 */}
      <h3 className="text-title font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
        选择一个会话，或发起新会话
      </h3>
      <TcButton
        intent="primary"
        onClick={onGoContacts}
        className="mt-5"
      >
        {/* A37：去掉行尾的「→」。按钮本身有底色和圆角，已经明确是「可点」，
            再挂一个箭头是重复的指示。 */}
        打开通讯录
      </TcButton>
    </div>
  );
}
