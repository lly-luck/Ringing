/**
 * 受控确认对话框（S5 共享）。
 *
 * 取代直接 `Modal.confirm`，便于页面控制 loading 与错误反馈。
 * 用法：
 * ```tsx
 * <ConfirmDialog open={open} title="删除铃声？" content="该操作不可撤销。"
 *   danger loading={pending} onConfirm={handle} onCancel={() => setOpen(false)} />
 * ```
 */

import { Modal } from "antd";
import type { ReactNode } from "react";

export interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  content?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  content,
  confirmText = "确定",
  cancelText = "取消",
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      title={title}
      okText={confirmText}
      cancelText={cancelText}
      confirmLoading={loading}
      okButtonProps={{ danger }}
      maskClosable={!loading}
      closable={!loading}
      cancelButtonProps={{ disabled: loading }}
      onOk={onConfirm}
      onCancel={onCancel}
      centered
    >
      {content}
    </Modal>
  );
}
