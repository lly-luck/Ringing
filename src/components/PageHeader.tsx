/**
 * 页面标题区（S5 共享）。
 *
 * 用法：
 * ```tsx
 * <PageHeader title="课表" description="设置每天的课程与铃声" extra={<Button>保存</Button>} />
 * ```
 */

import { Typography } from "antd";
import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  /** 右侧操作区（保存/新建等）。 */
  extra?: ReactNode;
  /** 标题前的图标。 */
  icon?: ReactNode;
}

export function PageHeader({ title, description, extra, icon }: PageHeaderProps) {
  return (
    <header className="page-header">
      <div className="page-header-main">
        {icon ? <span className="page-header-icon">{icon}</span> : null}
        <div>
          <Typography.Title level={3} className="page-header-title">
            {title}
          </Typography.Title>
          {description ? (
            <Typography.Paragraph type="secondary" className="page-header-desc">
              {description}
            </Typography.Paragraph>
          ) : null}
        </div>
      </div>
      {extra ? <div className="page-header-extra">{extra}</div> : null}
    </header>
  );
}
