; 旧卸载器已经固化在用户机器上。保护必须由新安装器在调用它之前完成。
!define PH_PARK_SUFFIX ".prompthub-upgrade-data"
!define PH_STOP_CODE 2
!define PH_NO_PROCESS 603
!define PH_POLL_MS 250
!define PH_POLL_COUNT 60
!define PH_INTERACTIVE_COUNT 4
!define PH_RESTORE_ATTEMPTS 5
!define PH_REPARSE_POINT 0x400
!define PH_DIRECTORY 0x10
!define PH_MAX_PATH 248
!define PH_DATA_ERROR "PromptHub data could not be protected. Setup stopped. Keep the original folder and any *${PH_PARK_SUFFIX} folder. / 无法安全保护数据，安装已停止。请保留原目录和所有 *${PH_PARK_SUFFIX} 目录。"

!macro phStop
  !ifdef BUILD_UNINSTALLER
    MessageBox MB_OK|MB_ICONSTOP "Uninstall stopped. Check permissions and move any data outside the installation folder first. / 卸载已停止。请确认权限并先在应用内将数据迁出安装目录。" /SD IDOK
  !else
    MessageBox MB_OK|MB_ICONSTOP "${PH_DATA_ERROR}" /SD IDOK
  !endif
  SetErrorLevel ${PH_STOP_CODE}
  Quit
!macroend

; 等待 Electron 完成 before-quit 和数据库释放。绝不按进程名强杀其他会话。
!macro customCheckAppRunning
  Push $R6
  Push $R7
  phWaitAgain:
    StrCpy $R6 ${PH_POLL_COUNT}
    ${ifNot} ${Silent}
    ${andIfNot} ${isUpdated}
      StrCpy $R6 ${PH_INTERACTIVE_COUNT}
    ${endif}
  phWait:
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R7
    StrCmp $R7 ${PH_NO_PROCESS} phStopped
    IntOp $R6 $R6 - 1
    ${if} $R6 > 0
      Sleep ${PH_POLL_MS}
      Goto phWait
    ${endif}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY phWaitAgain
    !ifndef BUILD_UNINSTALLER
      Call phRestoreData
    !endif
    SetErrorLevel ${PH_STOP_CODE}
    Quit
  phStopped:
    ${nsProcess::Unload}
    Pop $R7
    Pop $R6
    ClearErrors
!macroend

; 只接受普通目录和文件。不存在与拒绝访问必须区分，避免误把不可读目录当作空目录。
!macro phAttributes TARGET
  StrCpy $4 "${TARGET}"
  System::Call 'kernel32::GetFileAttributesW(w r4) i.r4 ?e'
  Pop $5
  ${if} $4 == -1
    ${if} $5 != 2
    ${andIf} $5 != 3
      !insertmacro phStop
    ${endif}
  ${else}
    IntOp $5 $4 & ${PH_REPARSE_POINT}
    ${if} $5 != 0
      !insertmacro phStop
    ${endif}
  ${endif}
!macroend

; 保护历史约定之外的根目录、显式子目录、旧安全点及单独备份。
; 不跟随联接，不尝试猜测未知布局的迁移位置。普通安装包不应携带任何库。
!macro phDefineTreeCheck PREFIX
  Function ${PREFIX}phCheckTree
    Exch $0
    Push $1
    Push $2
    Push $3
    StrLen $3 $0
    ${if} $3 >= ${PH_MAX_PATH}
      !insertmacro phStop
    ${endif}
    ClearErrors
    FindFirst $1 $2 "$0\*.*"
    ${if} ${Errors}
      !insertmacro phStop
    ${endif}
    phNextEntry:
      StrCmp $2 "" phEndTree
      StrCmp $2 "." phAdvance
      StrCmp $2 ".." phAdvance
      ${if} $2 == "prompthub.db"
      ${orIf} $2 == "backup-manifest.json"
      ${orIf} $2 == "PromptHub-upgrade-backups"
      ${orIf} $2 == "safety-points"
      ${orIf} $2 == "IndexedDB"
        !insertmacro phStop
      ${endif}
      StrCpy $3 "$0\$2"
      ; 可识别的 data 树将整个改名，含媒体、配置、快照及外部 Skill 链接。
      !ifndef BUILD_UNINSTALLER
        ${if} $phCheckingTarget == "1"
          StrCmp $3 "$INSTDIR\data" phAdvance
        ${endif}
      !endif
      !insertmacro phAttributes "$3"
      IntOp $4 $4 & ${PH_DIRECTORY}
      ${if} $4 != 0
        Push "$3"
        Call ${PREFIX}phCheckTree
      ${endif}
    phAdvance:
      FindNext $1 $2
      Goto phNextEntry
    phEndTree:
    FindClose $1
    ClearErrors
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend

; 同时处理长名、8.3 别名及尾分隔符。只有不存在的路径允许保留完整路径原文。
!macro phNormalizeRoot TARGET
  Push "${TARGET}"
  Call phNormalizeRoot
  Pop ${TARGET}
!macroend

; 模式切换可能触发两个旧卸载器。不同安装根必须逐个检查，不能合并用户库。
!macro phCheckRegistration HIVE
  ReadRegStr $0 ${HIVE} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${if} $0 == ""
      ReadRegStr $0 ${HIVE} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${endif}
  !endif
  ${if} $0 != ""
    ReadRegStr $1 ${HIVE} "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $1 == ""
      ; 与 electron-builder 的 GetInQuotes / GetFileParent 回退相同。
      Push "$0"
      Call GetInQuotes
      Pop $1
      ${if} $1 == ""
        !insertmacro phStop
      ${endif}
      Push "$1"
      Call GetFileParent
      Pop $1
    ${endif}
    !insertmacro phNormalizeRoot $1
    !insertmacro phAttributes "$1"
    ${if} $4 != -1
      ${if} $1 != $INSTDIR
        !insertmacro phAttributes "$1\data"
        ${if} $4 != -1
          !insertmacro phStop
        ${endif}
        Push "$1"
        Call phCheckTree
      ${endif}
    ${else}
      ; 卸载项残留时模板仍会尝试 ExecWait。仅当目录和卸载器都已消失才记录为无须卸载。
      Push "$0"
      Call GetInQuotes
      Pop $2
      ${if} $2 != ""
        !insertmacro phAttributes "$2"
        ${if} $4 == -1
          StrCpy $phMissing${HIVE} "1"
        ${endif}
      ${endif}
    ${endif}
  ${endif}
!macroend

; 模板的两个结果回调均可能发生在静默模式，Quit 前必须同步归位。
!macro phCheckUninstallResult MISSING
  ${if} ${Errors}
    ; 区分已核实的孤立注册项与真正的启动失败，非零退出码永不放行。
    ${if} ${MISSING} == "1"
    ${andIf} $R0 == 0
      ClearErrors
      Return
    ${endif}
  ${elseif} $R0 == 0
    Return
  ${endif}
  Call phRestoreData
  MessageBox MB_OK|MB_ICONSTOP "$(uninstallFailed): $R0" /SD IDOK
  SetErrorLevel ${PH_STOP_CODE}
  Quit
!macroend

!macro customUnInstallCheck
  ${if} $installMode == "all"
    !insertmacro phCheckUninstallResult $phMissingHKLM
  ${else}
    !insertmacro phCheckUninstallResult $phMissingHKCU
  ${endif}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro phCheckUninstallResult $phMissingHKCU
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    !insertmacro phDefineTreeCheck "un."

    ; 初始化时双注册仍可切换范围。隐藏必选段在选择完成后、模板 un.install 删除前执行。
    Section "un.-Protect PromptHub data"
      SectionIn RO
      !insertmacro phAttributes "$INSTDIR"
      ${if} $4 != -1
        !insertmacro phAttributes "$INSTDIR\data"
        ${if} $4 != -1
          !insertmacro phStop
        ${endif}
        Push "$INSTDIR"
        Call un.phCheckTree
      ${endif}
      ClearErrors
    SectionEnd
  !else
    Var phParked
    Var phRestoring
    Var phMissingHKCU
    Var phMissingHKLM
    Var phCheckingTarget
    Var phMachineFallback
    !insertmacro phDefineTreeCheck ""

    Function phNormalizeRoot
      Exch $0
      Push $2
      Push $3
      Push $4
      Push $5
      Push $6
      ClearErrors
      ${if} $0 == ""
        !insertmacro phStop
      ${endif}
      ; 先按字符串解析绝对路径。默认安装目录可能尚不存在，不能要求文件查找成功。
      ; 输入、输出分离，容量以 WCHAR 计，最后一个可选的指针参数传 NULL。
      System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r3'
      ${if} $3 <= 0
      ${orIf} $3 >= ${NSIS_MAX_STRLEN}
        !insertmacro phStop
      ${endif}
      ; 与后续目录树检查共用上限，避免向仅支持传统路径的 Shell 函数传入超长路径。
      ${if} $3 >= ${PH_MAX_PATH}
        !insertmacro phStop
      ${endif}
      StrCpy $0 "$2"
      phTrimRoot:
        ; 在去分隔符前拒绝卷根和共享根，避免把盘符根改成驱动器相对路径。
        System::Call 'shlwapi::PathIsRootW(w r0) i.r3'
        ${if} $3 != 0
          !insertmacro phStop
        ${endif}
        StrCpy $2 "$0" 1 -1
        ${if} $2 == "\"
        ${orIf} $2 == "/"
          StrCpy $0 "$0" -1
          Goto phTrimRoot
        ${endif}

      ; 仅对已存在的目录展开短名。保留缺失的尾部，绝不为比较路径而创建目录。
      StrCpy $6 "$0"
      phFindAncestor:
        !insertmacro phAttributes "$0"
        ${if} $4 == -1
          Push "$0"
          Call GetFileParent
          Pop $0
          ; GetFileParent 对盘符下的第一级目录返回 C:，不可拿它查询当前目录。
          StrLen $3 $0
          ${if} $3 <= 2
            Goto phKeepAbsolute
          ${endif}
          System::Call 'shlwapi::PathIsRootW(w r0) i.r3'
          ${if} $3 != 0
            Goto phKeepAbsolute
          ${endif}
          Goto phFindAncestor
        ${endif}
      IntOp $4 $4 & ${PH_DIRECTORY}
      ${if} $4 == 0
        !insertmacro phStop
      ${endif}
      System::Call 'kernel32::GetLongPathNameW(w r0, w .r2, i ${NSIS_MAX_STRLEN}) i.r3 ?e'
      Pop $4
      ${if} $3 == 0
        ; 查询期间目录消失时仍保留绝对路径，拒绝访问等其他错误继续阻断。
        ${if} $4 != 2
        ${andIf} $4 != 3
          !insertmacro phStop
        ${endif}
        Goto phKeepAbsolute
      ${elseif} $3 >= ${NSIS_MAX_STRLEN}
        !insertmacro phStop
      ${endif}
      StrLen $4 $0
      StrCpy $6 "$6" "" $4
      StrLen $4 $6
      IntOp $3 $3 + $4
      ${if} $3 >= ${NSIS_MAX_STRLEN}
      ${orIf} $3 >= ${PH_MAX_PATH}
        !insertmacro phStop
      ${endif}
      StrCpy $6 "$2$6"
      phKeepAbsolute:
      StrCpy $0 "$6"
      Pop $6
      Pop $5
      Pop $4
      Pop $3
      Pop $2
      Exch $0
      ClearErrors
    FunctionEnd

    ; 只恢复本次成功移出的原目录。拒绝接管上次中断或被其他进程写入的同名目录。
    Function phRestoreData
      ${if} $phParked != ""
      ${andIf} $phRestoring != "1"
        StrCpy $phRestoring "1"
        Push $4
        Push $5
        ${if} $phParked != "$INSTDIR${PH_PARK_SUFFIX}"
          !insertmacro phStop
        ${endif}
        CreateDirectory "$INSTDIR"
        !insertmacro phAttributes "$INSTDIR"
        !insertmacro phAttributes "$phParked"
        ${if} $4 == -1
          !insertmacro phStop
        ${endif}
        ; 归位期间如果已有其他进程重建了 data，保留两份目录等待人工确认。
        !insertmacro phAttributes "$INSTDIR\data"
        ${if} $4 != -1
          !insertmacro phStop
        ${endif}
        StrCpy $5 ${PH_RESTORE_ATTEMPTS}
        phRetryRestore:
          ClearErrors
          Rename "$phParked" "$INSTDIR\data"
          ${if} ${Errors}
            IntOp $5 $5 - 1
            ${if} $5 == 0
              !insertmacro phStop
            ${endif}
            Sleep ${PH_POLL_MS}
            Goto phRetryRestore
          ${endif}
        StrCpy $phParked ""
        StrCpy $phRestoring ""
        Pop $5
        Pop $4
      ${endif}
    FunctionEnd

    Function .onInstFailed
      Call phRestoreData
    FunctionEnd

    Function .onGUIEnd
      Call phRestoreData
    FunctionEnd

    ; customHeader 位于安装 Section 之前。隐藏前置 Section 同时覆盖静默及 UAC 内层安装，
    ; 避免只在可被跳过的页面回调中执行，也不在用户取消向导前搬动目录。
    Section "-Protect PromptHub data"
      ; 与 installer.nsi 的静默提权分支保持一致。外层不搬数据，内层先确定最终安装目录。
      !ifndef INSTALL_MODE_PER_ALL_USERS
        !ifndef ONE_CLICK
          ${if} $hasPerMachineInstallation == "1"
          ${andIf} ${Silent}
            ${ifNot} ${UAC_IsAdmin}
              Goto phWaitForElevation
            ${endif}
            !insertmacro setInstallModePerAllUsers
            ; 此时已提权。保留 InstallerState 恢复的目录，但仍尊重显式 /D 参数。
            ${if} $phMachineFallback != ""
              ${StdUtils.GetParameter} $R0 "D" ""
              ${if} $R0 == ""
                StrCpy $INSTDIR "$phMachineFallback"
              ${endif}
            ${endif}
            ; 提权和模式选择已经完成，避免后续模板再次从注册表覆盖已核验的长路径。
            StrCpy $hasPerMachineInstallation "0"
          ${endif}
        !endif
      !endif
      !insertmacro phNormalizeRoot $INSTDIR
      !insertmacro customCheckAppRunning
      ; installSection.nsh 仅在机器级安装时同时卸载两个范围的旧版本。
      !insertmacro phCheckRegistration HKCU
      ${if} $installMode == "all"
        !insertmacro phCheckRegistration HKLM
      ${endif}
      !insertmacro phAttributes "$INSTDIR${PH_PARK_SUFFIX}"
      ${if} $4 != -1
        !insertmacro phStop
      ${endif}
      !insertmacro phAttributes "$INSTDIR"
      ${if} $4 != -1
        StrCpy $phCheckingTarget "1"
        Push "$INSTDIR"
        Call phCheckTree
        StrCpy $phCheckingTarget ""
      ${endif}
      !insertmacro phAttributes "$INSTDIR\data"
      ${if} $4 != -1
        IntOp $4 $4 & ${PH_DIRECTORY}
        ${if} $4 == 0
          !insertmacro phStop
        ${endif}
        ${ifNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          !insertmacro phStop
        ${endif}
        ; 同卷、整目录、禁止覆盖。任何锁冲突都在旧卸载器启动前返回。
        ClearErrors
        Rename "$INSTDIR\data" "$INSTDIR${PH_PARK_SUFFIX}"
        ${if} ${Errors}
          !insertmacro phStop
        ${endif}
        StrCpy $phParked "$INSTDIR${PH_PARK_SUFFIX}"
      ${endif}
      phWaitForElevation:
      ClearErrors
    SectionEnd
  !endif
!macroend
