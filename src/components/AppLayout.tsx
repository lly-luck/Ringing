/**
 * 主窗口布局（S5）：左侧导航 + 右侧内容区，适配 1080×720。
 *
 * 导航项与 S6 页面一一对应：
 * 仪表盘 /dashboard、课表 /timetable、间隔 /interval、铃声 /sounds、设置 /settings。
 * 首次向导使用独立全屏布局，不在这里。
 */

import {
  CalendarOutlined,
  DashboardOutlined,
  FieldTimeOutlined,
  SettingOutlined,
  SoundOutlined,
} from "@ant-design/icons";
import { Alert, Layout, Menu, Typography } from "antd";
import { Outlet, useLocation, useNavigate } from "react-router-dom";

import { useAppStore } from "../stores/app";

const NAV_ITEMS = [
  { key: "/dashboard", icon: <DashboardOutlined />, label: "仪表盘" },
  { key: "/timetable", icon: <CalendarOutlined />, label: "课表" },
  { key: "/interval", icon: <FieldTimeOutlined />, label: "间隔" },
  { key: "/sounds", icon: <SoundOutlined />, label: "铃声" },
  { key: "/settings", icon: <SettingOutlined />, label: "设置" },
];

export function AppLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const notice = useAppStore((state) => state.notice);
  const clearNotice = useAppStore((state) => state.clearNotice);
  const lastError = useAppStore((state) => state.lastError);
  const clearError = useAppStore((state) => state.clearError);
  const version = useAppStore((state) => state.version);

  const selectedKey =
    NAV_ITEMS.find((item) => location.pathname.startsWith(item.key))?.key ?? "/dashboard";

  return (
    <Layout className="app-shell">
      <Layout.Sider width={208} className="app-sider" theme="light">
        <div className="app-brand">
          <span className="app-brand-mark" aria-hidden>
            铃
          </span>
          <div>
            <div className="app-brand-title">课间铃</div>
            <div className="app-brand-sub">ClassBell</div>
          </div>
        </div>
        <Menu
          mode="inline"
          selectedKeys={[selectedKey]}
          items={NAV_ITEMS}
          onClick={({ key }) => navigate(key)}
          className="app-nav"
        />
        <div className="app-sider-footer">
          <Typography.Text type="secondary">
            {version ? `v${version}` : "本地数据"}
          </Typography.Text>
          <Typography.Text type="secondary">离线运行</Typography.Text>
        </div>
      </Layout.Sider>

      <Layout>
        <Layout.Content className="app-content">
          {lastError ? (
            <Alert
              type="error"
              showIcon
              closable
              className="app-banner"
              message={lastError.message}
              description={lastError.details}
              onClose={clearError}
            />
          ) : null}
          {notice ? (
            <Alert
              type="info"
              showIcon
              closable
              className="app-banner"
              message={notice}
              onClose={clearNotice}
            />
          ) : null}
          <Outlet />
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
