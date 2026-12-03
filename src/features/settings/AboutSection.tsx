/**
 * 关于（S6-a5）：版本、开源许可证、音频版权说明。
 *
 * - 版本来自 `bootstrap.version`（store.version），不写死；
 * - 许可证与音频版权使用可滚动对话框展示，供发布文档（S8）继续补充完整清单。
 */

import { InfoCircleOutlined } from "@ant-design/icons";
import { Button, Descriptions, Modal, Typography } from "antd";
import { useState } from "react";

export interface AboutSectionProps {
  version: string;
  dataDir: string;
}

type AboutDialog = "license" | "audio" | null;

export function AboutSection({ version, dataDir }: AboutSectionProps) {
  const [dialog, setDialog] = useState<AboutDialog>(null);

  return (
    <div className="settings-card-body">
      <Descriptions column={1} size="small" className="settings-about">
        <Descriptions.Item label="版本">
          {version ? `课间铃 ClassBell v${version}` : "课间铃 ClassBell"}
        </Descriptions.Item>
        <Descriptions.Item label="应用标识">com.classbell.app</Descriptions.Item>
        <Descriptions.Item label="数据目录">
          <Typography.Text code copyable={{ text: dataDir || undefined }}>
            {dataDir || "尚未获取"}
          </Typography.Text>
        </Descriptions.Item>
        <Descriptions.Item label="开源许可证">
          <Button
            size="small"
            type="link"
            icon={<InfoCircleOutlined />}
            onClick={() => setDialog("license")}
          >
            查看许可证说明
          </Button>
        </Descriptions.Item>
        <Descriptions.Item label="音频版权">
          <Button
            size="small"
            type="link"
            icon={<InfoCircleOutlined />}
            onClick={() => setDialog("audio")}
          >
            查看音频版权说明
          </Button>
        </Descriptions.Item>
      </Descriptions>

      <Typography.Text type="secondary" className="settings-row-desc">
        课间铃完全离线运行，配置与音频保存在本机数据目录，不上传任何数据。
      </Typography.Text>

      <Modal
        open={dialog === "license"}
        title="开源许可证说明"
        footer={
          <Button type="primary" onClick={() => setDialog(null)}>
            关闭
          </Button>
        }
        onCancel={() => setDialog(null)}
      >
        <Typography.Paragraph>
          本仓库当前为个人自用版本，尚未附加正式的开源许可证（LICENSE 文件）。
          公开分发前需由发布流程补充许可证文本，并随安装包提供。
        </Typography.Paragraph>
        <Typography.Paragraph>
          第三方依赖遵循各自许可证：React、Ant Design、zustand、zod、dayjs
          均为 MIT；Tauri 为 MIT / Apache-2.0；rodio、winreg 等 Rust crate
          遵循各自声明的许可证。完整第三方许可证清单由 S8 发布文档提供。
        </Typography.Paragraph>
      </Modal>

      <Modal
        open={dialog === "audio"}
        title="音频版权说明"
        footer={
          <Button type="primary" onClick={() => setDialog(null)}>
            关闭
          </Button>
        }
        onCancel={() => setDialog(null)}
      >
        <Typography.Paragraph>
          内置铃声共 7 个，分为两类：
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>脚本合成 WAV（5 个）</strong>：经典上课铃、电子提示音、轻柔风铃、
          木质敲击、简短提示。由 `scripts/generate_sounds.py` 使用 Python 标准库合成，
          不含第三方音频素材，无第三方音频版权。
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>用户提供的 MP3（2 个）</strong>：老式课铃 `bell-7054`、节日课堂铃
          `festive-chime`。素材由用户提供，当前仅用于个人自用；公开分发前需确认授权，
          来源与授权状态会在发布文档中注明。
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary">
          「静音」不是音频文件，只抑制铃声并保留通知/全屏提醒。
        </Typography.Paragraph>
      </Modal>
    </div>
  );
}
