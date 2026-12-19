; OmniFetch NSIS 自定义片段

; 升级前备份安装目录下的 downloads，避免旧卸载器把用户文件一起清掉
; 注意：robocopy 是控制台程序，必须用 nsExec 隐藏窗口，否则安装时会闪一个 cmd 黑框
!macro customInit
  ; 升级/覆盖安装前：只结束「安装在当前目录内」的 OmniFetch / ffmpeg / yt-dlp 等进程，
  ; 别处同名的程序不误杀；再去掉只读属性，避免覆盖文件时 MoveFile 错误 5。
  FileOpen $0 "$TEMP\omnifetch-close-running.ps1" w
  FileWrite $0 'param([string]$$Dir)$\r$\n'
  FileWrite $0 'if (-not (Test-Path -LiteralPath $$Dir)) { exit 0 }$\r$\n'
  FileWrite $0 '$$full = [IO.Path]::GetFullPath($$Dir).TrimEnd("\") + "\"$\r$\n'
  FileWrite $0 'Get-Process | Where-Object { try { $$_.Path -and $$_.Path.StartsWith($$full, [StringComparison]::OrdinalIgnoreCase) -and $$_.ProcessName -notlike "unins*" } catch { $$false } } | Stop-Process -Force -ErrorAction SilentlyContinue$\r$\n'
  FileClose $0
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TEMP\omnifetch-close-running.ps1" "$INSTDIR"'
  Pop $0
  Delete "$TEMP\omnifetch-close-running.ps1"
  Sleep 300
  nsExec::ExecToLog '"$SYSDIR\attrib.exe" -R "$INSTDIR\*" /S /D'
  Pop $0

  ; 升级前备份安装目录下的 downloads，避免旧卸载器把用户文件一起清掉
  ; 注意：robocopy 是控制台程序，必须用 nsExec 隐藏窗口，否则安装时会闪一个 cmd 黑框
  RMDir /r "$TEMP\omnifetch-downloads-backup"
  IfFileExists "$INSTDIR\downloads\*.*" 0 omni_backup_done
    CreateDirectory "$TEMP\omnifetch-downloads-backup"
    nsExec::ExecToLog '"$SYSDIR\robocopy.exe" "$INSTDIR\downloads" "$TEMP\omnifetch-downloads-backup" /E /NFL /NDL /NJH /NJS'
    Pop $0
  omni_backup_done:
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\OmniFetch" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\OmniFetch" "Version" "${VERSION}"
  IfFileExists "$TEMP\omnifetch-downloads-backup\*.*" 0 omni_restore_done
    CreateDirectory "$INSTDIR\downloads"
    nsExec::ExecToLog '"$SYSDIR\robocopy.exe" "$TEMP\omnifetch-downloads-backup" "$INSTDIR\downloads" /E /NFL /NDL /NJH /NJS'
    Pop $0
    RMDir /r "$TEMP\omnifetch-downloads-backup"
  omni_restore_done:
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\OmniFetch"
!macroend
