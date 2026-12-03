/**
 * 空状态（S5 共享）。
 *
 * 说明为什么为空，并给出下一步操作；S6 页面不要再用裸 `Empty`。
 */

import { Empty, Space, Typography } from "antd";
import type { ReactNode } from "react";

export interface EmptyStateProps {
  /** 主标题，如「今天没有更多铃声」。 */
  title: ReactNode;
  /** 原因或下一步说明。 */
  description?: ReactNode;
  /** 操作按钮。 */
  action?: ReactNode;
  /** 自定义图标/插画。 */
  icon?: ReactNode;
}

export function EmptyState({ title, description, action, icon }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <Empty
        image={icon ?? Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <Space direction="vertical" size={4} className="empty-state-text">
            <Typography.Text strong>{title}</Typography.Text>
            {description ? (
              <Typography.Text type="secondary">{description}</Typography.Text>
            ) : null}
          </Space>
        }
      >
        {action}
      </Empty>
    </div>
  );
}
