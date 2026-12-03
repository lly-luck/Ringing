; S2-a5：卸载清理。
;
; Tauri 默认 NSIS 模板会：
; - 删除带 System.AppUserModel.ID 的开始菜单/桌面快捷方式与跳转列表；
; - 删除自启值 `HKCU\...\Run\课间铃`（PRODUCTNAME）。
;
; 但应用自启（S2-a3）按契约使用值名 `ClassBell`，与 PRODUCTNAME「课间铃」不同，
; 因此默认模板漏删。这里在卸载后额外删除该值，与 S8「卸载清理自启项」交接。
;
; 安装/升级时保留自启项（$UpdateMode = 1 时默认模板也会保留）。

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClassBell"
!macroend
