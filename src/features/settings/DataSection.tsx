/**
 * 数据操作（S6-a5）：导出/导入 JSON、打开数据/日志目录、恢复默认设置。
 *
 * 安全约定：
 * - 导出只含配置，不含自定义音频；完整备份需复制数据目录（页面明确提示）；
 * - 导入会先由后端备份当前配置，非法 JSON 不会写入；前端对取消与失败分别提示；
 * - 恢复默认必须经过确认对话框，且保留已导入的自定义铃声条目。
 */

import {
  DeleteOutlined,
  ExportOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  ImportOutlined,
} from "@ant-design/icons";
import { Alert, Button, Typography } from "antd";

export interface DataSectionProps {
  dataDir: string;
  exporting?: boolean;
  importing?: boolean;
  openingData?: boolean;
  openingLog?: boolean;
  resetting?: boolean;
  error: string | null;
  onExport: () => void;
  onImport: () => void;
  onOpenData: () => void;
  onOpenLog: () => void;
  onRestoreDefaults: () => void;
  onDismissError: () => void;
}

export function DataSection({
  dataDir,
  exporting = false,
  importing = false,
  openingData = false,
  openingLog = false,
  resetting = false,
  error,
  onExport,
  onImport,
  onOpenData,
  onOpenLog,
  onRestoreDefaults,
  onDismissError,
}: DataSectionProps) {
  return (
    <div className="settings-card-body">
      <Alert
        type="warning"
        showIcon
        className="settings-inline-alert"
        message="导出 JSON 不含自定义音频"
        description="导出的 JSON 只包含配置；要完整备份，请复制数据目录（其中含 sounds/ 自定义音频与 config.json）。"
      />

      <div className="settings-data-dir">
        <span className="settings-row-title">数据目录</span>
        <Typography.Text code copyable={{ text: dataDir || undefined }} className="settings-data-path">
          {dataDir || "尚未获取"}
        </Typography.Text>
      </div>

      {error ? (
        <Alert
          type="error"
          showIcon
          closable
          className="settings-inline-alert"
          message="数据操作未完成"
          description={error}
          onClose={onDismissError}
        />
      ) : null}

      <div className="settings-data-list">
        <div className="settings-data-row">
          <div className="settings-row-main">
            <span className="settings-row-title">导出配置</span>
            <Typography.Text type="secondary" className="settings-row-desc">
              保存为单个 JSON 文件；取消保存不会报错，也不会修改当前配置。
            </Typography.Text>
          </div>
          <Button icon={<ExportOutlined />} loading={exporting} onClick={onExport}>
            导出 JSON
          </Button>
        </div>

        <div className="settings-data-row">
          <div className="settings-row-main">
            <span className="settings-row-title">导入配置</span>
            <Typography.Text type="secondary" className="settings-row-desc">
              会替换当前配置；后端会先备份当前配置，非法文件不会写入。
            </Typography.Text>
          </div>
          <Button icon={<ImportOutlined />} loading={importing} onClick={onImport}>
            导入 JSON
          </Button>
        </div>

        <div className="settings-data-row">
          <div className="settings-row-main">
            <span className="settings-row-title">数据与日志</span>
            <Typography.Text type="secondary" className="settings-row-desc">
              在资源管理器中打开数据目录或日志目录，便于备份与排查问题。
            </Typography.Text>
          </div>
          <div className="settings-actions">
            <Button
              icon={<FolderOpenOutlined />}
              loading={openingData}
              onClick={onOpenData}
            >
              打开数据目录
            </Button>
            <Button icon={<FileTextOutlined />} loading={openingLog} onClick={onOpenLog}>
              打开日志目录
            </Button>
          </div>
        </div>

        <div className="settings-data-row settings-data-row-danger">
          <div className="settings-row-main">
            <span className="settings-row-title">恢复默认设置</span>
            <Typography.Text type="secondary" className="settings-row-desc">
              重置课表、间隔、铃声、通知、全屏与通用设置；已导入的自定义铃声条目会保留。
            </Typography.Text>
          </div>
          <Button
            danger
            icon={<DeleteOutlined />}
            loading={resetting}
            onClick={onRestoreDefaults}
          >
            恢复默认设置
          </Button>
        </div>
      </div>
    </div>
  );
}
